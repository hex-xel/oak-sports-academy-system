import { type NextRequest, NextResponse } from "next/server";
import { extractAdminToken } from "@/lib/session";
import { apiGetDocumentSignedUrl } from "@/lib/api";

/**
 * BFF Route Handler: GET /api/admin/registrations/[id]/documents/[documentId]
 * Generates a short-lived 60-second authorized signed URL for private document viewing.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; documentId: string }> },
): Promise<NextResponse> {
  const token = extractAdminToken(request.headers.get("cookie"));
  if (!token) {
    return NextResponse.json({ code: "UNAUTHENTICATED", message: "Sign in required." }, { status: 401 });
  }

  const { id, documentId } = await params;
  try {
    const result = await apiGetDocumentSignedUrl(token, id, documentId);
    if (!result.ok) {
      return NextResponse.json(result.error, { status: result.status });
    }
    return NextResponse.json(result.data, { status: 200 });
  } catch (err) {
    console.error("[bff document signed url] error:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { code: "INTERNAL_ERROR", message: "Could not generate private document link." },
      { status: 502 },
    );
  }
}
