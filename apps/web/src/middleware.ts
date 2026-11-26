/**
 * Next.js Edge Middleware — CSRF origin enforcement and session guard.
 *
 * This middleware runs on the Next.js Edge Runtime before any Route Handler or
 * Server Component processes the request. It enforces two boundaries:
 *
 * 1. CSRF Origin Check (mutating requests):
 *    POST, PUT, PATCH, DELETE requests that target /api/ routes must carry an
 *    Origin or Referer header whose origin matches the application origin
 *    (derived from the request's own host). Cross-origin requests without a
 *    matching origin header are rejected with 403 to prevent CSRF attacks.
 *
 *    GET requests are excluded because they are safe/idempotent and because
 *    browser-initiated GET navigations (links, Server Component fetches) do not
 *    send an Origin header.
 *
 * 2. Session Guard (admin routes):
 *    Requests to /(admin)/* routes that do not carry an oak_admin_session cookie
 *    are redirected to /login immediately in the edge runtime — before any
 *    Server Component fetch or database call. This is a fast-path guard only;
 *    the actual session validation (token integrity and DB check) is performed
 *    in the Route Handler / Server Component via getAdminSession().
 *
 * Matcher:
 *    The middleware only runs on paths that need protection (see the `config` export).
 *    Static assets (/_next/static/, /favicon.ico, /images/) are excluded.
 */

import { type NextRequest, NextResponse } from "next/server";
import { ADMIN_SESSION_COOKIE } from "@/lib/session";

/**
 * Check whether the request Origin/Referer matches the expected same-origin host.
 *
 * @param request Incoming Next.js edge request.
 * @returns true if the origin is acceptable; false if the request should be rejected.
 */
function isSameOrigin(request: NextRequest): boolean {
  // Derive the expected origin from the request's own Host header.
  const protocol = request.nextUrl.protocol; // "http:" or "https:"
  const host = request.headers.get("host");
  if (!host) return false; // No Host header — reject.

  const expectedOrigin = `${protocol}//${host}`;

  // Prefer the Origin header; fall back to the Referer origin.
  const origin = request.headers.get("origin");
  if (origin) {
    return origin === expectedOrigin;
  }

  const referer = request.headers.get("referer");
  if (referer) {
    try {
      const refererOrigin = new URL(referer).origin;
      return refererOrigin === expectedOrigin;
    } catch {
      // Malformed Referer — reject.
      return false;
    }
  }

  // No Origin and no Referer on a mutating request — reject to be safe.
  return false;
}

/**
 * Edge Middleware entry point.
 * Runs before Route Handlers and Server Components on matched paths.
 *
 * @param request Incoming Next.js edge request.
 * @returns NextResponse.next() to continue, a redirect, or a 403 response.
 */
export function middleware(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl;
  const method = request.method.toUpperCase();

  // ── CSRF Origin Check ──────────────────────────────────────────────────────
  // Block cross-origin mutating requests targeting the BFF API routes.
  const isMutating = ["POST", "PUT", "PATCH", "DELETE"].includes(method);
  const isBffRoute = pathname.startsWith("/api/");

  if (isMutating && isBffRoute) {
    if (!isSameOrigin(request)) {
      return new NextResponse(
        JSON.stringify({ code: "FORBIDDEN", message: "Cross-origin request blocked." }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    }
  }

  // ── Admin Session Guard ────────────────────────────────────────────────────
  // Fast-path redirect for admin pages that lack a session cookie.
  // Protects the root admin landing (/), registrations (/registrations),
  // free trial coordinator (/free-trial), and legacy /admin routes.
  const isAdminPage =
    pathname === "/" ||
    pathname.startsWith("/registrations") ||
    pathname === "/students" || pathname.startsWith("/students/") ||
    pathname === "/notifications" ||
    pathname.startsWith("/free-trial") ||
    pathname.startsWith("/payments") ||
    pathname.startsWith("/training") ||
    pathname.startsWith("/schedule") ||
    pathname.startsWith("/admin");
  if (isAdminPage) {
    const cookieHeader = request.headers.get("cookie");
    const hasSessionCookie =
      typeof cookieHeader === "string" && cookieHeader.includes(ADMIN_SESSION_COOKIE + "=");

    if (!hasSessionCookie) {
      // Redirect to /login, preserving the original path as a "next" query param
      // so the login page can redirect back after successful authentication.
      const loginUrl = request.nextUrl.clone();
      loginUrl.pathname = "/login";
      loginUrl.searchParams.set("next", pathname);
      return NextResponse.redirect(loginUrl);
    }
  }

  return NextResponse.next();
}

/**
 * Middleware matcher configuration.
 *
 * Include:
 * - /api/* — BFF Route Handler paths (CSRF check for mutating requests).
 * - /admin/* — Admin-only pages (session cookie presence check).
 * - /login  — Needed to prevent redirect loops when already authenticated.
 *
 * Exclude:
 * - /_next/static/ and /_next/image/ — Next.js internal asset serving.
 * - /favicon.ico, /images/ — Static public assets.
 */
export const config = {
  matcher: [
    /*
     * Match all paths EXCEPT:
     * - Next.js internals (_next/*)
     * - Public static files (favicon, images, etc.)
     */
    "/((?!_next/static|_next/image|favicon.ico|images/).*)",
  ],
};
