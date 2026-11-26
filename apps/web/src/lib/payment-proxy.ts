import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "./session";
import { apiPaymentReceiptContent, apiRenewalReceiptContent, apiDecidePayment, apiListPayments, apiPaymentDetail, apiRetryPaymentEmail, callApi } from "./api";
import type { DecideEnrollmentPaymentRequest } from "@shared/enrollment";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const headers = { "Cache-Control": "no-store" };
const failure = (status: number, code: string, message: string) => NextResponse.json({ code, message }, { status, headers });

/**
 * Proxy fixed payment reads/decisions and matching delivery retry using the HttpOnly/CSRF boundary.
 * @param request Incoming same-origin BFF request; never forwards arbitrary headers/URLs.
 * @param kind Fixed operation selected by the route module, not a request parameter.
 * @param id Detail/decision UUID; list omits it. Malformed paths/query/JSON are refused.
 * @param deliveryId Linked delivery UUID, required only for the retry operation.
 * @returns No-store JSON; tokens remain server-only. Network failures return safe 502.
 * @remarks API owns permission/body validation and commits decisions. No automatic retries/logged PII.
 */
export async function proxyPayment(request: NextRequest, kind: "list" | "detail" | "decision" | "retry" | "receipt" | "renewal-decision" | "renewal-operation" | "renewal-receipt", id?: string, deliveryId?: string): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) return failure(401, "UNAUTHENTICATED", "Sign in required.");
  if (kind !== "list" && (!id || !uuid.test(id))) return failure(400, "VALIDATION_ERROR", "Invalid payment identifier.");
  if (kind === "retry" && (!deliveryId || !uuid.test(deliveryId))) return failure(400, "VALIDATION_ERROR", "Invalid delivery identifier.");
  const allowed = kind === "list" ? ["search", "status", "cursor", "limit", "activity"] : kind === "detail" ? ["activity"] : [];
  const query = request.nextUrl.searchParams;
  for (const key of query.keys()) {
    if (!allowed.includes(key) || query.getAll(key).length !== 1) return failure(400, "VALIDATION_ERROR", "Invalid payment query.");
  }
  if (query.get("activity") && !["background", "interactive"].includes(query.get("activity")!)) {
    return failure(400, "VALIDATION_ERROR", "Invalid activity.");
  }
  let body: DecideEnrollmentPaymentRequest | undefined;
  if (kind === "decision" || kind === "renewal-decision" || kind === "retry") {
    if (Number(request.headers.get("content-length") ?? "0") > 4096) return failure(413, "VALIDATION_ERROR", "Payment request is too large.");
    try {
      const text = await request.text();
      if (new TextEncoder().encode(text).length > 4096) return failure(413, "VALIDATION_ERROR", "Payment request is too large.");
      body = JSON.parse(text) as DecideEnrollmentPaymentRequest;
      if (kind === "retry" && (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 0)) {
        return failure(400, "VALIDATION_ERROR", "Retry accepts an empty object only.");
      }
    }
    catch { return failure(400, "VALIDATION_ERROR", "Invalid JSON payload."); }
  }
  try {
    if (kind === "renewal-receipt" || kind === "receipt") {
      const response = await (kind === "receipt" ? apiPaymentReceiptContent(token, id!) : apiRenewalReceiptContent(token, id!));
      const mime = response.headers.get("content-type")?.split(";")[0];
      if (!response.ok || !response.body || (mime !== "image/png" && mime !== "image/jpeg")) {
        await response.body?.cancel();
        return failure(response.ok ? 502 : response.status, "INTERNAL_ERROR", "Private receipt is unavailable.");
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 5_242_880) {
            await reader.cancel();
            return failure(502, "INTERNAL_ERROR", "Private receipt exceeds the image limit.");
          }
          chunks.push(part.value);
        }
      } finally { reader.releaseLock(); }
      if (size < 5120) return failure(502, "INTERNAL_ERROR", "Private receipt is incomplete.");
      return new NextResponse(Uint8Array.from(Buffer.concat(chunks)), {
        headers: { ...headers, "Content-Type": mime, "X-Content-Type-Options": "nosniff" },
      });
    }
    const authorization = { Authorization: `Bearer ${token}` };
    const result = kind === "renewal-decision"
      ? await callApi<unknown>(`/api/v1/admin/renewal-payments/${id!}/decision`, {
        method: "POST", cache: "no-store", headers: { ...authorization, "Content-Type": "application/json" }, body: JSON.stringify(body),
      }, 25_000)
      : kind === "renewal-operation"
      ? await callApi<unknown>(`/api/v1/admin/renewals/operations/${id!}`, { method: "GET", cache: "no-store", headers: authorization })
      : kind === "list" ? await apiListPayments(token, query)
      : kind === "detail" ? await apiPaymentDetail(token, id!, query.get("activity") === "interactive")
      : kind === "retry" ? await apiRetryPaymentEmail(token, id!, deliveryId!)
      : await apiDecidePayment(token, id!, body!);
    return NextResponse.json(result.ok ? result.data : result.error, { status: result.status,
      headers: { ...headers, ...(!result.ok && result.retryAfter ? { "Retry-After": result.retryAfter } : {}) } });
  } catch {
    return failure(502, "INTERNAL_ERROR", kind === "decision" || kind === "renewal-decision"
      ? "Decision result is not confirmed. Refresh or retry the original decision."
      : "Could not reach the payment service. Try again.");
  }
}
