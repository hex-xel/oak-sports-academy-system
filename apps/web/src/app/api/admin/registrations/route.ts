import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "@/lib/session";
import { apiListRegistrations } from "@/lib/api";

/**
 * BFF Route Handler: GET /api/admin/registrations
 * Proxies search, status filter, and pagination queries to the Express API.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) {
    return NextResponse.json({ code: "UNAUTHENTICATED", message: "Sign in required." }, { status: 401 });
  }

  const { searchParams } = request.nextUrl;
  const search = searchParams.get("search") ?? undefined;
  const status = searchParams.get("status") ?? undefined;
  const cursor = searchParams.get("cursor") ?? undefined;
  const limitParam = searchParams.get("limit");
  const limit = limitParam ? parseInt(limitParam, 10) : undefined;

  try {
    const result = await apiListRegistrations(token, { search, status, trialQueue: searchParams.get("trialQueue") ?? undefined, enrollmentQueue: searchParams.get("enrollmentQueue") ?? undefined, cursor, limit });
    if (!result.ok) {
      return NextResponse.json(result.error, { status: result.status,
        headers: result.retryAfter ? { "Retry-After": result.retryAfter } : {} });
    }
    return NextResponse.json(result.data, { status: 200 });
  } catch (err) {
    console.error("[bff registrations list] error:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { code: "INTERNAL_ERROR", message: "Could not reach the registration service." },
      { status: 502 },
    );
  }
}
