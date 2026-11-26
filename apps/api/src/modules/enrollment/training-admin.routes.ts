import type { Router } from "express";
import { z } from "zod";
import { PERMISSIONS } from "@oak/shared";

/**
 * Register bounded offer reads and explicit fee-only PATCH protected by PACKAGES_MANAGE.
 * @param router Existing /api/v1 router with global body/quota/no-store/error handling.
 * @returns Nothing; adds handlers returning curated JSON only after transaction commit.
 * @throws Request errors pass to safe middleware; no database work runs at registration.
 * @remarks Background reads do not renew sessions; successful explicit refresh/PATCH does.
 * No provider call, package-rule edit or automatic replay is introduced.
 */
export function registerTrainingAdminRoutes(router: Router): void {
  const read = z.object({ activity: z.enum(["background", "interactive"]).default("background") }).strict();
  const target = z.object({ id: z.string().uuid() }).strict();
  const dependencies = () => Promise.all([import("../../middleware/require-auth.js"), import("./training-admin.service.js")]);
  router.get("/admin/training/offers", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { activity } = read.parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE, async ({ tx }) => ({ offers: await service.listAdminOffers(tx) }), { activity })(req, res, next);
    }).catch(next);
  });
  router.get("/admin/training/offers/:id", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); const { activity } = read.parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE, async ({ tx }) => ({ offer: await service.getAdminOffer(tx, id) }), { activity })(req, res, next);
    }).catch(next);
  });
  router.patch("/admin/training/offers/:id", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params); z.object({}).strict().parse(req.query);
      return requireAuth(PERMISSIONS.PACKAGES_MANAGE, async ({ tx }) => ({ offer: await service.updateOfferFee(tx, id, req.body) }), { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
}
