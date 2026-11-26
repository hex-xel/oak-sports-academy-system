import type { Router } from "express";
import type { RateLimiters } from "../../middleware/rate-limit.js";

/**
 * Mount Administrator browser login, session verification and logout routes.
 * 
 * Routes:
 * - POST /auth/admin/login: Rate-limited login setting HttpOnly session cookie.
 * - GET  /auth/admin/session: Read current admin identity via cookie or proxy bearer.
 * - POST /auth/admin/logout: Revoke current admin session and clear cookie.
 * 
 * @param router Versioned application router receiving the admin auth routes.
 * @param limiters Application-owned rate limiters for login protection.
 * @remarks Lazy controller import preserves T030 environment-free app construction contract.
 */
export function registerAdminAuthRoutes(router: Router, limiters: RateLimiters): void {
  router.post("/auth/admin/login", limiters.loginIp, limiters.loginEmail, (req, res, next) => {
    void import("./admin-auth.controller.js").then(({ adminLoginController }) => adminLoginController(req, res, next)).catch(next);
  });
  router.get("/auth/admin/session", (req, res, next) => {
    void import("./admin-auth.controller.js").then(({ adminSessionController }) => adminSessionController(req, res, next)).catch(next);
  });
  router.post("/auth/admin/logout", (req, res, next) => {
    void import("./admin-auth.controller.js").then(({ adminLogoutController }) => adminLogoutController(req, res, next)).catch(next);
  });
}
