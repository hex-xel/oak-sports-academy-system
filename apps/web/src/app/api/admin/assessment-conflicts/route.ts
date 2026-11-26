import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "@/lib/session";
import { callApi } from "@/lib/api";

/** Read a bounded interval overlap preview through the fixed Admin upstream. */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) return NextResponse.json({ message: "Sign in required." }, { status: 401 });
  const search = request.nextUrl.searchParams;
  if ([...search.keys()].some(key => !["startsAt", "endsAt"].includes(key)) ||
    ["startsAt", "endsAt"].some(key => search.getAll(key).length !== 1 || (search.get(key)?.length ?? 0) > 40)) {
    return NextResponse.json({ message: "Invalid interval." }, { status: 400 });
  }
  try {
    const result = await callApi<unknown>(`/api/v1/admin/assessment-conflicts?${search}`, {
      method: "GET", cache: "no-store", headers: { Authorization: `Bearer ${token}` },
    });
    return NextResponse.json(result.ok ? result.data : result.error, { status: result.status });
  } catch { return NextResponse.json({ message: "Could not check assessment conflicts. Please retry." }, { status: 502 }); }
}
