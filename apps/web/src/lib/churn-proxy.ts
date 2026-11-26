import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "./session";
import { callApi } from "./api";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const headers = { "Cache-Control": "no-store" };
const fail = (status: number, code: string, message: string) => NextResponse.json({ code, message }, { status, headers });

/**
 * Proxy only enumerated synthetic churn routes with HttpOnly auth, same-origin mutation protection and bounded JSON.
 * @param request Incoming Next request. @param segments Server route path components, validated against fixed methods/shapes.
 * @returns No-store API JSON/Retry-After or safe failure; no token/credential is returned to browser code.
 * @throws No transport error escapes. Mutations never auto-retry;502means original operation must be reconciled.
 */
export async function proxyChurn(request: NextRequest, segments: readonly string[]): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) return fail(401, "UNAUTHENTICATED", "Sign in required.");
  const method=request.method.toUpperCase();
  const valid=(method==="GET"&&segments.length===0)||(method==="POST"&&segments.length===1&&/^SYN-[0-9]{3}$/.test(segments[0]??""))||
   (method==="GET"&&segments.length===2&&segments[0]==="operations"&&uuid.test(segments[1]??""));
  if(!valid)return fail(400,"VALIDATION_ERROR","Invalid churn route.");
  const writeLike = method !== "GET"; const mutation = writeLike;
  if (writeLike) {
    let origin = request.headers.get("origin");
    if (!origin) { try { origin = new URL(request.headers.get("referer") ?? "").origin; } catch { origin = null; } }
    if (origin !== request.nextUrl.origin) return fail(403, "FORBIDDEN", "Cross-origin request blocked.");
  }
  const allowed = method==="GET"&&segments.length===0 ? ["activity"] : [];
  const query = request.nextUrl.searchParams;
  for (const key of query.keys()) if (!allowed.includes(key) || query.getAll(key).length !== 1) return fail(400, "VALIDATION_ERROR", "Invalid churn query.");
  let body: string | undefined;
  if (writeLike) {
    if (Number(request.headers.get("content-length") ?? "0") > 8192) return fail(413, "PAYLOAD_TOO_LARGE", "Request too large.");
    try {
      const reader = request.body?.getReader(); if (!reader) return fail(400, "VALIDATION_ERROR", "JSON object required.");
      const decoder = new TextDecoder(); let bytes = 0; let content = "";
      try {
        for (;;) { const chunk = await reader.read(); if (chunk.done) break; bytes += chunk.value.byteLength;
          if (bytes > 8192) { await reader.cancel(); return fail(413, "PAYLOAD_TOO_LARGE", "Request too large."); }
          content += decoder.decode(chunk.value, { stream: true }); }
        content += decoder.decode();
      } finally { reader.releaseLock(); }
      const value: unknown = JSON.parse(content);
      if (!value || typeof value !== "object" || Array.isArray(value)) return fail(400, "VALIDATION_ERROR", "JSON object required.");
      body = JSON.stringify(value);
    } catch { return fail(400, "VALIDATION_ERROR", "Invalid JSON payload."); }
  }
  try {
    const path = `/api/v1/admin/churn${segments.length?"/"+segments.map(encodeURIComponent).join("/"):""}${query.size ? `?${query.toString()}` : ""}`;
    const result = await callApi<unknown>(path, { method, cache: "no-store", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body }) });
    return NextResponse.json(result.ok ? result.data : result.error, { status: result.status,
      headers: { ...headers, ...(!result.ok && result.retryAfter ? { "Retry-After": result.retryAfter } : {}) } });
  } catch { return fail(502, "INTERNAL_ERROR", mutation ? "Save result is unknown. Check the original operation before another change." : "Could not load synthetic risk. Please retry."); }
}
