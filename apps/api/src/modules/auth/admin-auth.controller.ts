import { createHash } from "node:crypto";
import type { CookieOptions, Request, RequestHandler } from "express";
import type { AdminLoginResponse, AdminSessionResponse } from "@oak/shared";
import { prisma, withSession } from "../../lib/prisma.js";
import { readBearerToken } from "../../middleware/require-auth.js";
import { ApiError, SessionContextError } from "../../middleware/error-handler.js";
import { authParamsSchema, authQuerySchema, loginSchema, logoutSchema } from "./auth.schemas.js";
import { adminLogin } from "./admin-auth.service.js";
import { revokeSession } from "./session.service.js";

/** Name of the HttpOnly session cookie used for browser Admin sessions. */
export const ADMIN_SESSION_COOKIE_NAME = "oak_admin_session";

/**
 * Construct secure cookie attributes for the Administrator browser session.
 * 
 * Guarantees:
 * - httpOnly: true ensures client-side scripts cannot access the session token (mitigates XSS token theft).
 * - sameSite: "lax" prevents CSRF attacks during cross-site requests while enabling safe top-level navigations.
 * - secure: true in production ensures the cookie is only transmitted over HTTPS.
 * - path: "/" makes the cookie available across the entire admin web interface.
 * - expires: matches the server's 8-hour absolute session ceiling.
 * 
 * @param expiresAt Absolute expiration date computed during session creation.
 * @returns Standard Express CookieOptions configuration.
 */
export function getAdminCookieOptions(expiresAt: Date): CookieOptions {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: expiresAt,
  };
}

/**
 * Extract the Administrator session token from the Cookie header,
 * or fall back to the Authorization: Bearer header when forwarded by the Next.js proxy.
 * 
 * @param req Incoming Express request.
 * @returns 64-hex-character session token.
 * @throws SessionContextError if no valid session token is provided.
 */
export function readAdminToken(req: Request): string {
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader === "string") {
    const cookies = cookieHeader.split(";");
    for (const cookie of cookies) {
      const [name, ...rest] = cookie.trim().split("=");
      if (name === ADMIN_SESSION_COOKIE_NAME) {
        const val = decodeURIComponent(rest.join("="));
        if (typeof val === "string" && !/\s/.test(val) && /^[A-Za-z0-9._~+/-]+=*$/.test(val)) {
          return val;
        }
      }
    }
  }
  // Fall back to Authorization: Bearer header (forwarded by Next.js BFF proxy)
  return readBearerToken(req);
}

/**
 * Authenticate an Administrator and set an HttpOnly session cookie.
 * 
 * Security and Boundary Guarantees:
 * - Rejects requests from mobile platforms (X-Client-Platform: mobile).
 * - Enforces role === "ADMIN"; Students attempting login receive FORBIDDEN (403).
 * - Session token is delivered ONLY via the HttpOnly cookie, NEVER in the JSON response body.
 * - Response body contains strictly safe Admin identity, landingPath, and expiration timestamp.
 * 
 * @param req Incoming browser/web request with email and password credentials.
 * @param res Express response receiving the HttpOnly cookie and safe Admin user JSON.
 * @param next Error handler for sanitized failure responses.
 */
export const adminLoginController: RequestHandler = (req, res, next) => {
  void (async () => {
    // Enforce that native mobile clients cannot authenticate via browser Admin routes
    const platformHeader = req.headers["x-client-platform"];
    if (typeof platformHeader === "string" && platformHeader.toLowerCase() === "mobile") {
      throw new ApiError("UNSUPPORTED_CLIENT");
    }

    authParamsSchema.parse(req.params);
    authQuerySchema.parse(req.query);
    const input = loginSchema.parse(req.body);

    const agent = req.get("user-agent");
    const result = await adminLogin(input, {
      ...(req.ip ? { ipAddress: req.ip } : {}),
      ...(agent ? { userAgent: agent } : {}),
    });

    // Deliver session token strictly via HttpOnly cookie
    res.cookie(ADMIN_SESSION_COOKIE_NAME, result.sessionToken, getAdminCookieOptions(result.expiresAt));

    // Deliver safe JSON projection without token material
    const response: AdminLoginResponse = {
      user: {
        id: result.user.id,
        email: result.user.email,
        role: "ADMIN",
        status: "ACTIVE",
      },
      landingPath: "/admin",
      expiresAt: result.expiresAt.toISOString(),
    };

    res.status(200).json(response);
  })().catch(next);
};

/**
 * Verify the Administrator session from the cookie or translated proxy header.
 * 
 * Security and Boundary Guarantees:
 * - Session identity is resolved in PostgreSQL via transaction-local oak_set_session_context.
 * - Rejects sessions with role !== "ADMIN" with FORBIDDEN (403).
 * - Never returns token hashes, passwords, or bearer material.
 * - Runs with activity: "background" so restore checks do not artificially renew idle timeouts.
 * 
 * @param req Request containing the admin session cookie or translated Bearer token.
 * @param res Response delivering the safe AdminSessionResponse JSON.
 * @param next Error handler.
 */
export const adminSessionController: RequestHandler = (req, res, next) => {
  void (async () => {
    authParamsSchema.parse(req.params);
    authQuerySchema.parse(req.query);

    const token = readAdminToken(req);
    const hash = createHash("sha256").update(token, "utf8").digest("hex");

    const result = await withSession(hash, async (tx, user) => {
      if (user.role !== "ADMIN" || user.status !== "ACTIVE") {
        throw new ApiError("FORBIDDEN");
      }

      const session = await tx.session.findUnique({
        where: { tokenHash: hash },
        select: { userId: true, expiresAt: true },
      });

      if (!session || session.userId !== user.id) {
        throw new SessionContextError();
      }

      const response: AdminSessionResponse = {
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          role: "ADMIN",
          status: "ACTIVE",
        },
        landingPath: "/admin",
        expiresAt: session.expiresAt.toISOString(),
      };

      return response;
    }, prisma, "background");

    res.status(200).json(result);
  })().catch(next);
};

/**
 * Revoke the current Administrator session and clear the session cookie.
 * 
 * Security and Boundary Guarantees:
 * - Revocation is idempotent; valid unknown or already-revoked tokens receive 204.
 * - Clears the session cookie with matching path, httpOnly, and sameSite attributes.
 * - Revokes strictly the current session token; does not invalidate other administrative devices.
 * 
 * @param req Request containing the session cookie or Bearer header to revoke.
 * @param res Response clearing the cookie and returning HTTP 204 No Content.
 * @param next Error handler.
 */
export const adminLogoutController: RequestHandler = (req, res, next) => {
  void (async () => {
    authParamsSchema.parse(req.params);
    authQuerySchema.parse(req.query);
    logoutSchema.parse(req.body);

    const token = readAdminToken(req);
    await revokeSession(token);

    // Clear the cookie immediately
    res.clearCookie(ADMIN_SESSION_COOKIE_NAME, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
    });

    res.status(204).end();
  })().catch(next);
};
