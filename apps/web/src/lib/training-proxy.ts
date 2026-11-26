import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "./session";
import { callApi } from "./api";
import type { EnrollmentOffer, UpdateEnrollmentOfferRequest } from "@shared/enrollment";

/**
 * Proxy fixed Admin first-Group offer reads/fee PATCH using cookie and existing CSRF boundaries.
 * @param request Incoming BFF request. @param id Optional actual offer UUID.
 * @param update Fixed route-selected PATCH mode; never request-selected upstream.
 * @returns No-store curated JSON or safe error; token stays server-only. No automatic retry.
 * @throws No transport errors escape; unknown save result requires authoritative reload.
 */
export async function proxyTraining(request: NextRequest, id?: string, update = false): Promise<NextResponse> {
  const headers = { "Cache-Control": "no-store" };
  const fail = (status: number, code: string, message: string) => NextResponse.json({ code, message }, { status, headers });
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) return fail(401, "UNAUTHENTICATED", "Sign in required.");
  if ((update && !id) || (id && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) return fail(400, "VALIDATION_ERROR", "Invalid offer identifier.");
  const query = request.nextUrl.searchParams;
  for (const key of query.keys()) if (update || key !== "activity" || query.getAll(key).length !== 1) return fail(400, "VALIDATION_ERROR", "Invalid query.");
  const activity = query.get("activity") ?? "background";
  if (!["background", "interactive"].includes(activity)) return fail(400, "VALIDATION_ERROR", "Invalid activity.");
  let body: UpdateEnrollmentOfferRequest | undefined;
  if (update) {
    if (Number(request.headers.get("content-length") ?? 0) > 2048) return fail(413, "VALIDATION_ERROR", "Request too large.");
    try {
      const text = await request.text();
      if (new TextEncoder().encode(text).length > 2048) return fail(413, "VALIDATION_ERROR", "Request too large.");
      body = JSON.parse(text) as UpdateEnrollmentOfferRequest;
    } catch { return fail(400, "VALIDATION_ERROR", "Invalid JSON payload."); }
  }
  try {
    const result = await callApi<{ offers: EnrollmentOffer[] } | { offer: EnrollmentOffer }>(
      `/api/v1/admin/training/offers${id ? `/${encodeURIComponent(id)}` : ""}${update ? "" : `?activity=${activity}`}`, {
        method: update ? "PATCH" : "GET", cache: "no-store", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(update ? { body: JSON.stringify(body) } : {}),
      });
    return NextResponse.json(result.ok ? result.data : result.error, { status: result.status,
      headers: { ...headers, ...(!result.ok && result.retryAfter ? { "Retry-After": result.retryAfter } : {}) } });
  } catch { return fail(502, "INTERNAL_ERROR", update ? "Save result is not confirmed. Reload the current fee before reviewing another change." : "Could not load training offers."); }
}
