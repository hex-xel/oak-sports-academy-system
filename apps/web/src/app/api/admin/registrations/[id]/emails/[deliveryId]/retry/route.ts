import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "@/lib/session";
import { apiRetryNotification } from "@/lib/api";

/**
 * BFF Route Handler: POST /api/admin/registrations/[id]/emails/[deliveryId]/retry
 * Proxies explicit notification retry requests to the Express API.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; deliveryId: string }> },
): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) {
    return NextResponse.json({ code: "UNAUTHENTICATED", message: "Sign in required." }, { status: 401 });
  }

  const { id, deliveryId } = await params;
  try {
    const result = await apiRetryNotification(token, id, deliveryId);
    if (!result.ok) {
      return NextResponse.json(result.error, { status: result.status });
    }
    return NextResponse.json(result.data, { status: result.status });
  } catch (err) {
    console.error("[bff retry notification] error:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { code: "INTERNAL_ERROR", message: "Could not retry notification dispatch." },
      { status: 502 },
    );
  }
}
