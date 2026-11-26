import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "@/lib/session";
import { apiRecordDecision } from "@/lib/api";
import type { AssessmentDecisionRequest } from "@shared/index";

/**
 * BFF Route Handler: POST /api/admin/registrations/[id]/decision
 * Proxies versioned assessment decisions (APPROVE or REJECT) to the Express API.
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
  let body: AssessmentDecisionRequest;
  try {
    body = (await request.json()) as AssessmentDecisionRequest;
  } catch {
    return NextResponse.json({ code: "VALIDATION_ERROR", message: "Invalid JSON payload." }, { status: 400 });
  }

  try {
    const result = await apiRecordDecision(token, id, body);
    if (!result.ok) {
      return NextResponse.json(result.error, { status: result.status });
    }
    return NextResponse.json(result.data, { status: result.status });
  } catch (err) {
    console.error("[bff record decision] error:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { code: "INTERNAL_ERROR", message: "Could not record assessment decision." },
      { status: 502 },
    );
  }
}
