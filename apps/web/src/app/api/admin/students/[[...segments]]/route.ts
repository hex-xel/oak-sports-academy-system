import { type NextRequest, NextResponse } from "next/server";
import { callApi } from "@/lib/api";
import { extractAdminToken } from "@/lib/session";

const headers = { "Cache-Control": "no-store" };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const listKeys = new Set(["search", "type", "cursor", "limit"]);

/**
 * Proxies only the Admin Student directory and single-Student GET routes.
 * @param request Incoming request containing the HttpOnly Admin session cookie.
 * @param context Route segments resolved by Next.
 * @returns Private no-store response or safe failure. The API verifies access.
 * @throws Framework parameter-resolution errors. Transport failures return 502.
 */
export async function GET(request: NextRequest, context: {
  params: Promise<{ segments?: string[] }>;
}): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401, headers });
  const segments = (await context.params).segments ?? [];
  const id = segments[0];
  const query = request.nextUrl.searchParams;
  if (segments.length > 1 || (id && !uuid.test(id)) || [...query.keys()].some(
    key => Boolean(id) || !listKeys.has(key) || query.getAll(key).length !== 1,
  )) return NextResponse.json({ code: "VALIDATION_ERROR" }, { status: 400, headers });

  try {
    const path = `/api/v1/admin/students${id ? `/${id}` : ""}${query.size ? `?${query}` : ""}`;
    const result = await callApi<unknown>(path, {
      method: "GET", cache: "no-store", headers: { Authorization: `Bearer ${token}` },
    });
    return NextResponse.json(result.ok ? result.data : result.error, { status: result.status, headers });
  } catch {
    return NextResponse.json({ code: "INTERNAL_ERROR" }, { status: 502, headers });
  }
}
