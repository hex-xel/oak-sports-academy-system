import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "@/lib/session";
import { apiGetRegistrationDetail, callApi } from "@/lib/api";

/**
 * BFF Route Handler: GET /api/admin/registrations/[id]
 * Proxies application detail requests to the Express API.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) {
    return NextResponse.json({ code: "UNAUTHENTICATED", message: "Sign in required." }, { status: 401 });
  }

  const { id } = await params;
  try {
    const result = await apiGetRegistrationDetail(token, id);
    if (!result.ok) {
      return NextResponse.json(result.error, { status: result.status });
    }
    return NextResponse.json(result.data, { status: 200 });
  } catch (err) {
    console.error("[bff registration detail] error:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { code: "INTERNAL_ERROR", message: "Could not reach the registration service." },
      { status: 502 },
    );
  }
}

/** Proxies a signed-in Administrator's identity correction for one registration. */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) {
    return NextResponse.json({ code: "UNAUTHENTICATED" }, { status: 401 });
  }
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return NextResponse.json({ code: "VALIDATION_ERROR" }, { status: 400 });
  }
  try {
    const result = await callApi(`/api/v1/admin/registrations/${id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: await request.text(),
    });
    return NextResponse.json(result.ok ? result.data : result.error, { status: result.status });
  } catch {
    return NextResponse.json({ code: "INTERNAL_ERROR" }, { status: 502 });
  }
}