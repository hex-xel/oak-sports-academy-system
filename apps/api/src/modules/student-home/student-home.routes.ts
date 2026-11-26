import type { Router } from "express";
import { z } from "zod";
import { PERMISSIONS } from "@oak/shared";

const querySchema = z.object({ activity: z.enum(["background", "interactive"]).default("background") }).strict();

/**
 * Mount the own-account native Student Home summary using existing session security.
 * @param router Existing versioned API router; no arbitrary target identity is accepted.
 * @returns Nothing; registers GET /student/home without environment/database I/O.
 * @throws Request-time validation/session/database errors through the safe error handler.
 * @remarks Dependencies are lazy so constructing the app does not initialize Prisma.
 */
export function registerStudentHomeRoutes(router: Router): void {
  router.get("/student/home", (req, res, next) => {
    void Promise.all([
      import("../../middleware/require-auth.js"), import("./student-home.service.js"),
    ]).then(([{ requireAuth }, { getStudentHome }]) => {
      const query = querySchema.parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ, ({ tx, user }) => getStudentHome(tx, user),
        { activity: query.activity })(req, res, next);
    }).catch(next);
  });
}
