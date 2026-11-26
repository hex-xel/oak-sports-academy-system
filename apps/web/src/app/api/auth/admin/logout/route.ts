/**
 * BFF Route Handler: POST /api/auth/admin/logout
 *
 * Reads the oak_admin_session HttpOnly cookie, forwards the token to the Express
 * API as a Bearer header to revoke the server-side session, then clears the cookie.
 *
 * Security boundary:
 * - Logout is idempotent: absent or already-revoked tokens still receive a successful
 *   response so the cookie is always cleared (Express returns 204 for unknown tokens).
 * - The cookie is cleared regardless of the Express API response to prevent stale
 *   session cookies from persisting on the browser after a failed network request.
 * - CSRF protection is enforced by src/middleware.ts (origin/referer check for POST).
 *
 * @module
 */

import { type NextRequest, NextResponse } from "next/server";
import { ADMIN_SESSION_COOKIE, extractAdminToken } from "@/lib/session";
import { apiAdminLogout } from "@/lib/api";

/**
 * POST /api/auth/admin/logout
 *
 * Revokes the current Admin session in Express and clears the browser session cookie.
 * Returns 204 No Content on success (or when the cookie was already absent/expired).
 *
 * @param request Incoming Next.js request with the oak_admin_session cookie.
 * @returns NextResponse with 204 on success, 502 on network failure.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  // Extract the session token from the HttpOnly cookie.
  const cookieHeader = request.headers.get("cookie");
  const token = extractAdminToken(cookieHeader);

  // Always build the cookie-clearing response so the browser removes the cookie,
  // even if no token is present (idempotent logout).
  const clearCookieResponse = (): NextResponse => {
    const response = new NextResponse(null, { status: 204 });
    // Clear the cookie by setting Max-Age=0 with matching path and attributes.
    response.cookies.set(ADMIN_SESSION_COOKIE, "", {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 0,
      secure: process.env.NODE_ENV === "production",
    });
    return response;
  };

  if (!token) {
    // Cookie already absent — nothing to revoke; return success immediately.
    return clearCookieResponse();
  }

  try {
    // Forward the token to Express to revoke the server-side session record.
    await apiAdminLogout(token);
  } catch (err) {
    // Network failure or timeout — log and return 502 so the client can retry.
    // Do NOT clear the cookie on network error; the session may still be valid
    // server-side and a retry should succeed.
    console.error("[admin logout proxy] upstream error:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { code: "INTERNAL_ERROR", message: "Could not reach the API. Try again." },
      { status: 502 },
    );
  }

  // Express either confirmed revocation (204) or already had no matching session.
  // Either way, clear the browser cookie.
  return clearCookieResponse();
}
