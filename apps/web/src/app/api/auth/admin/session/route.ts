/**
 * BFF Route Handler: GET /api/auth/admin/session
 *
 * Reads the oak_admin_session HttpOnly cookie from the browser request and
 * translates it into an Authorization: Bearer header for the Express API.
 *
 * Security boundary:
 * - Browser JS cannot read the HttpOnly cookie; this server-side handler extracts it.
 * - The token is forwarded to Express as a Bearer header (server-to-server).
 * - The JSON response is the safe AdminSessionResponse: { user, landingPath, expiresAt }.
 *   It NEVER contains a session token or password hash.
 * - On absent/expired cookie or any API error, returns 401 (unauthenticated).
 *
 * @module
 */

import { type NextRequest, NextResponse } from "next/server";
import { ADMIN_SESSION_COOKIE, extractAdminToken } from "@/lib/session";
import { apiAdminSession } from "@/lib/api";

/**
 * GET /api/auth/admin/session
 *
 * Validates the current Admin session by forwarding the cookie token to Express.
 * Returns the safe AdminSessionResponse or 401 if the session is invalid.
 *
 * @param request Incoming Next.js request with the oak_admin_session cookie.
 * @returns NextResponse with AdminSessionResponse JSON or 401/502 on failure.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  // Extract the session token from the HttpOnly cookie (inaccessible to browser JS).
  const cookieHeader = request.headers.get("cookie");
  const token = extractAdminToken(cookieHeader);

  if (!token) {
    // No cookie present — return 401 so the client can redirect to /login.
    return NextResponse.json(
      { code: "UNAUTHENTICATED", message: "No active admin session." },
      { status: 401 },
    );
  }

  let result: Awaited<ReturnType<typeof apiAdminSession>>;
  try {
    // Forward the extracted token to Express as a Bearer header (BFF translation).
    result = await apiAdminSession(token);
  } catch (err) {
    console.error("[admin session proxy] upstream error:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { code: "INTERNAL_ERROR", message: "Could not verify session. Try again." },
      { status: 502 },
    );
  }

  if (!result.ok) {
    // Express rejected the session (expired, revoked, wrong role) — treat as unauthenticated.
    // Clear the stale cookie so the browser does not keep sending it.
    const response = NextResponse.json(result.error, { status: result.status });
    response.cookies.delete(ADMIN_SESSION_COOKIE);
    return response;
  }

  return NextResponse.json(result.data, { status: 200 });
}
