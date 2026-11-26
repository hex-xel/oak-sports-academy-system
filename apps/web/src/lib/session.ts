/**
 * Server-only Admin session guard.
 *
 * This module reads the oak_admin_session cookie from the incoming Next.js request,
 * validates the session against the Express API (/api/v1/auth/admin/session), and
 * returns the resolved AdminSessionResponse or null if the session is absent/invalid.
 *
 * Usage rules:
 * - Import ONLY in Server Components, Route Handlers, and Next.js middleware.
 * - NEVER import in Client Components — this module uses server-only APIs.
 * - The raw session token is read from the cookie and forwarded as a Bearer token to
 *   the Express API; it is never stored in React state, localStorage, or returned as JSON.
 * - On session absence or any API error, callers should redirect to /login (not expose
 *   session details in an error boundary).
 *
 * Cookie name must match ADMIN_SESSION_COOKIE_NAME in apps/api/src/modules/auth/admin-auth.controller.ts.
 */

// Next.js bundler resolution: no .js extension on local or alias imports.
import type { AdminSessionResponse } from "@shared/index";
import { apiAdminSession } from "./api";

/** Cookie name must stay in sync with the Express API's ADMIN_SESSION_COOKIE_NAME. */
export const ADMIN_SESSION_COOKIE = "oak_admin_session";

/**
 * Extract the oak_admin_session token value from a raw Cookie header string.
 * Parses only the named cookie; does not evaluate or trust any other cookie attribute.
 *
 * @param cookieHeader Raw value of the Cookie HTTP header (may be undefined).
 * @returns The URL-decoded session token, or null if the cookie is absent or malformed.
 */
export function extractAdminToken(cookieHeader: string | null | undefined): string | null {
  if (!cookieHeader) return null;

  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name?.trim() === ADMIN_SESSION_COOKIE) {
      const value = rest.join("=").trim();
      if (!value) return null;
      try {
        const decoded = decodeURIComponent(value);
        // Validate token looks like a base64url/hex string; no whitespace or angle brackets.
        if (/\s|[<>]/.test(decoded)) return null;
        return decoded;
      } catch {
        // decodeURIComponent throws on malformed percent-encoding; treat as absent.
        return null;
      }
    }
  }
  return null;
}

/**
 * Resolve the authenticated Admin session from the Next.js request cookies.
 *
 * Makes a server-to-server call to GET /api/v1/auth/admin/session by forwarding the
 * session token as an Authorization: Bearer header. This is the BFF translation step
 * that converts the browser's HttpOnly cookie into an authenticated Express API call.
 *
 * @param cookieHeader Raw Cookie header from the incoming request (may be undefined).
 * @returns Resolved AdminSessionResponse if the session is valid and active, or null.
 * @remarks
 * - Returns null for absent cookies, expired sessions, revoked sessions, and API errors.
 * - Callers MUST treat null as unauthenticated and redirect to /login.
 * - Network errors are caught and treated as null to prevent crashing Server Components.
 */
export async function getAdminSession(
  cookieHeader: string | null | undefined,
): Promise<AdminSessionResponse | null> {
  const token = extractAdminToken(cookieHeader);
  if (!token) return null;

  try {
    const result = await apiAdminSession(token);
    if (result.ok) return result.data;
    // Any API error (401, 403, 500) is treated as an unauthenticated session.
    return null;
  } catch {
    // Network failure, timeout, or body size limit — treat as unauthenticated.
    return null;
  }
}
