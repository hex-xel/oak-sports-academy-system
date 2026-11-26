import type { Router } from "express";
import { z } from "zod";
import { PERMISSIONS } from "@oak/shared";
import { enrollmentHistoryQuerySchema } from "../enrollment/enrollment.schemas.js";

/**
 * Mount the Student's own durable payment outcomes with bounded pagination.
 * @param router Existing /api/v1 router supplying global body/quota/no-store handling.
 * @returns Nothing; adds one SELF_READ handler with independent Student ownership checks.
 * @throws Request errors pass to safe middleware; no database I/O at registration.
 * @remarks Only successful explicit refresh renews idle validity. No delivery or writes.
 */
export function registerPaymentOutcomeRoutes(router: Router): void {
  const query = enrollmentHistoryQuerySchema.extend({ activity: z.enum(["background", "interactive"]).default("background") });
  router.get("/student/notifications", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./payment-outcomes.service.js")]).then(([{ requireAuth }, service]) => {
      const { activity, ...input } = query.parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ, ({ tx }) => service.listPaymentOutcomes(tx, {
        limit: input.limit, ...(input.cursor ? { cursor: input.cursor } : {}),
      }), { activity })(req, res, next);
    }).catch(next);
  });
}
