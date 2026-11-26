import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "@/lib/session";
import { callApi } from "@/lib/api";

/** Retry a registration receipt through the fixed authenticated upstream; no recipient overrides. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) return NextResponse.json({ message: "Sign in required." }, { status: 401 });
  const { id } = await params;
  if (!/^[a-f0-9-]{36}$/i.test(id)) return NextResponse.json({ message: "Invalid application." }, { status: 400 });
  try {
    const result = await callApi<unknown>(`/api/v1/admin/registrations/${encodeURIComponent(id)}/submission-email/retry`, {
      method: "POST", cache: "no-store", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: "{}",
    });
    return NextResponse.json(result.ok ? result.data : result.error, { status: result.status });
  } catch {
    return NextResponse.json({ message: "Could not confirm email status. Refresh before retrying." }, { status: 502 });
  }
}
