import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "@/lib/session";
import { apiScheduleTrial } from "@/lib/api";
import type { ScheduleTrialRequest } from "@shared/index";

/**
 * BFF Route Handler: POST /api/admin/registrations/[id]/trial
 * Proxies versioned trial schedule creation to the Express API.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) {
    return NextResponse.json({ code: "UNAUTHENTICATED", message: "Sign in required." }, { status: 401 });
  }

  const { id } = await params;
  let body: ScheduleTrialRequest;
  try {
    body = (await request.json()) as ScheduleTrialRequest;
  } catch {
    return NextResponse.json({ code: "VALIDATION_ERROR", message: "Invalid JSON payload." }, { status: 400 });
  }

  try {
    const result = await apiScheduleTrial(token, id, body);
    if (!result.ok) {
      return NextResponse.json(result.error, { status: result.status });
    }
    return NextResponse.json(result.data, { status: result.status });
  } catch (err) {
    console.error("[bff schedule trial] error:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { code: "INTERNAL_ERROR", message: "Could not schedule trial assessment." },
      { status: 502 },
    );
  }
}
