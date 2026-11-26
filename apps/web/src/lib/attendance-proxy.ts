import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "./session";
import { callApi, apiAbsenceEvidenceContent } from "./api";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const headers = { "Cache-Control": "no-store" };
const fail = (status: number, code: string, message: string) => NextResponse.json({ code, message }, { status, headers });
const maxBytes = 8192;

/**
 * Bridge only fixed attendance GETs and confirmed mark POSTs through the HttpOnly Admin session.
 * @param request Incoming same-site Next request; caller cannot select an upstream URL or bearer token.
 * @param segments Catch-all path components validated against exact methods, UUIDs and query keys.
 * @returns No-store API JSON and bounded Retry-After, or static safe validation/transport feedback.
 * @throws No transport/parser exception escapes; no request is automatically retried.
 * @remarks POST requires same origin, JSON object and at most8KiB of actual streamed bytes.
 * A failed save may have committed: reconcile its original operation before another change.
 */
export async function proxyAttendance(request: NextRequest, segments: readonly string[]): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) return fail(401, "UNAUTHENTICATED", "Sign in required.");
  const [resource, id, action] = segments; const method = request.method.toUpperCase(); const write = method === "POST";
  const list = segments.length === 1 && resource === "sessions";
  const detail = segments.length === 2 && resource === "sessions" && uuid.test(id ?? "");
  const operation = segments.length === 2 && resource === "operations" && uuid.test(id ?? "");
  const marks = segments.length === 3 && resource === "sessions" && uuid.test(id ?? "") && action === "marks";
  const reasons = segments.length === 1 && resource === "reasons";
  const reason = segments.length === 2 && resource === "reasons" && uuid.test(id ?? "");
  const decision = segments.length === 3 && resource === "reasons" && uuid.test(id ?? "") && action === "decision";
  const reasonOperation = segments.length === 2 && resource === "reason-operations" && uuid.test(id ?? "");
  const content = segments.length === 3 && resource === "evidence" && uuid.test(id ?? "") && action === "content";
  if (!(method === "GET" && (list || detail || operation || reasons || reason || reasonOperation || content)) && !(write && (marks || decision))) return fail(400, "VALIDATION_ERROR", "Invalid attendance route.");
  if (write) {
    let origin = request.headers.get("origin");
    if (!origin) { try { origin = new URL(request.headers.get("referer") ?? "").origin; } catch { origin = null; } }
    if (origin !== request.nextUrl.origin) return fail(403, "FORBIDDEN", "Cross-origin request blocked.");
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return fail(400, "VALIDATION_ERROR", "JSON object required.");
  }
  const allowed = write || operation || reasonOperation || content ? [] : reasons ? ["state", "cursor", "limit", "activity"] : reason ? ["cursor", "limit", "activity"] : list ? ["date", "cursor", "limit", "activity"] : ["activity"];
  const query = request.nextUrl.searchParams;
  for (const key of query.keys()) if (!allowed.includes(key) || query.getAll(key).length !== 1) return fail(400, "VALIDATION_ERROR", "Invalid attendance query.");
  if (content) {
    try {
      const response = await apiAbsenceEvidenceContent(token, id!); const mime = response.headers.get("content-type")?.split(";")[0];
      if (!response.ok) {
        await response.body?.cancel();
        const code = response.status === 401 ? "UNAUTHENTICATED" : response.status === 403 ? "FORBIDDEN" : response.status === 429 ? "RATE_LIMITED" : response.status >= 500 ? "INTERNAL_ERROR" : "ATTENDANCE_CONFLICT";
        const result = fail(response.status, code, "Private evidence is unavailable. Please retry when permitted.");
        if (response.status === 429) { const wait = response.headers.get("retry-after"); result.headers.set("Retry-After", wait && /^\d{1,5}$/.test(wait) ? wait : "60"); }
        return result;
      }
      if (!response.body || (mime !== "image/png" && mime !== "image/jpeg")) { await response.body?.cancel(); return fail(502, "INTERNAL_ERROR", "Private evidence could not be verified."); }
      const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
      try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength;
        if (size > 5242880) { await reader.cancel(); return fail(502, "INTERNAL_ERROR", "Private evidence could not be verified."); } chunks.push(part.value); } }
      finally { reader.releaseLock(); }
      if (size < 5120) return fail(502, "INTERNAL_ERROR", "Private evidence could not be verified.");
      return new NextResponse(Uint8Array.from(Buffer.concat(chunks)), { headers: { ...headers, "Content-Type": mime, "Content-Disposition": "inline", "X-Content-Type-Options": "nosniff" } });
    } catch { return fail(502, "INTERNAL_ERROR", "Could not load private evidence. Please retry."); }
  }
  let body: string | undefined;
  if (write) {
    const declared = request.headers.get("content-length");
    if (declared !== null && (!/^\d+$/.test(declared) || !Number.isSafeInteger(Number(declared)))) return fail(400, "VALIDATION_ERROR", "Invalid request length.");
    if (Number(declared ?? "0") > maxBytes) return fail(413, "PAYLOAD_TOO_LARGE", "Request too large.");
    try {
      const reader = request.body?.getReader();
      if (!reader) return fail(400, "VALIDATION_ERROR", "JSON object required.");
      const decoder = new TextDecoder("utf-8", { fatal: true }); let bytes = 0; let content = "";
      try {
        for (;;) {
          const chunk = await reader.read(); if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > maxBytes) { await reader.cancel(); return fail(413, "PAYLOAD_TOO_LARGE", "Request too large."); }
          content += decoder.decode(chunk.value, { stream: true });
        }
        content += decoder.decode();
      } finally { reader.releaseLock(); }
      const value: unknown = JSON.parse(content);
      if (!value || typeof value !== "object" || Array.isArray(value)) return fail(400, "VALIDATION_ERROR", "JSON object required.");
      body = JSON.stringify(value);
    } catch { return fail(400, "VALIDATION_ERROR", "Invalid JSON payload."); }
  }
  try {
    const path = `/api/v1/admin/attendance/${segments.map(encodeURIComponent).join("/")}${query.size ? `?${query.toString()}` : ""}`;
    const result = await callApi<unknown>(path, { method, cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body }) });
    return NextResponse.json(result.ok ? result.data : result.error, { status: result.status,
      headers: { ...headers, ...(!result.ok && result.retryAfter ? { "Retry-After": result.retryAfter } : {}) } });
  } catch { return fail(502, "INTERNAL_ERROR", write ? "Save result is unknown. Check the original operation before another change." : "Could not load attendance. Please retry."); }
}
