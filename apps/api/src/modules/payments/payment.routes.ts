import { decideRenewalPayment, recoverRenewalDecision } from "../enrollment/renewal.service.js";
import type { Router } from "express";
import { createHash } from "node:crypto";
import type { AssessmentEmailSender } from "../../lib/email.js";
import { z } from "zod";
import { PERMISSIONS } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { adminPaymentQuerySchema } from "./payment.service.js";

const query = adminPaymentQuerySchema.extend({ activity: z.enum(["background", "interactive"]).default("background") });
const target = z.object({ id: z.string().uuid() }).strict();
const empty = z.object({}).strict();

/**
 * Mount bounded Admin reconciliation and explicit versioned terminal decisions.
 * @param router Existing globally protected API router; routes require PAYMENTS_MANAGE.
 * @param injectedSender Test-only or trusted preconfigured bounded transactional sender.
 * @returns Nothing; adds handlers with verified transactions and post-commit-only JSON.
 * @throws Safe errors through middleware. Successful explicit refresh/mutation renews idle validity.
 * @remarks Background reads never renew. Optional email runs after commit in fresh verified
 * transactions; explicit retries operate on the matching delivery, never the payment decision.
 */
export function registerPaymentRoutes(router: Router, injectedSender?: AssessmentEmailSender): void {
  const dependencies = () => Promise.all([import("../../middleware/require-auth.js"), import("./payment.service.js")]);
  let configuredSender: AssessmentEmailSender | undefined;
  const sender = async () => {
    if (injectedSender) return injectedSender;
    if (process.env.NODE_ENV === "test") return undefined;
    if (!configuredSender) {
      try {
        const [{ parseRegistrationEnv }, { createAssessmentEmailSender }] = await Promise.all([
          import("../../config/registration-env.js"), import("../../lib/email.js"),
        ]);
        configuredSender = createAssessmentEmailSender(parseRegistrationEnv());
      } catch { return undefined; }
    }
    return configuredSender;
  };
  router.get("/admin/payments", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { activity, ...input } = query.parse(req.query);
      return requireAuth(PERMISSIONS.PAYMENTS_MANAGE, ({ tx }) => service.listAdminPayments(tx, input), { activity })(req, res, next);
    }).catch(next);
  });
  router.get("/admin/payments/:id", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const { id } = target.parse(req.params);
      const { activity } = z.object({ activity: query.shape.activity }).strict().parse(req.query);
      return requireAuth(PERMISSIONS.PAYMENTS_MANAGE, ({ tx }) => service.getAdminPaymentReview(tx, id), { activity })(req, res, next);
    }).catch(next);
  });
  router.post("/admin/renewal-payments/:id/decision", (req, res, next) => {
    void dependencies().then(([{ requireAuth }]) => {
      const { id } = target.parse(req.params);
      empty.parse(req.query);
      return requireAuth(PERMISSIONS.PAYMENTS_MANAGE, ({ tx }) => decideRenewalPayment(tx, id, req.body),
        { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.get("/admin/renewals/operations/:id", (req, res, next) => {
    void dependencies().then(([{ requireAuth }]) => {
      const { id } = target.parse(req.params);
      empty.parse(req.query);
      return requireAuth(PERMISSIONS.PAYMENTS_MANAGE, ({ tx }) => recoverRenewalDecision(tx, id),
        { activity: "background" })(req, res, next);
    }).catch(next);
  });
  router.post("/admin/payments/:id/decision", (req, res, next) => {
    void dependencies().then(([{ requireAuth, readBearerToken }, service]) => {
      const { id } = target.parse(req.params); empty.parse(req.query);
      const tokenHash = createHash("sha256").update(readBearerToken(req)).digest("hex");
      return requireAuth(PERMISSIONS.PAYMENTS_MANAGE, ({ tx }) => service.decidePayment(tx, id, req.body),
        { activity: "interactive", afterCommit: async result => {
          try {
            const email = await sender();
            if (!email || !result.delivery) return result;
            const [{ withSession }, { sendPaymentOutcome }] = await Promise.all([
              import("../../lib/prisma.js"), import("../notifications/payment-outcomes.service.js"),
            ]);
            const delivery = await sendPaymentOutcome(work => withSession(tokenHash, tx => work(tx)), id, email);
            return { ...result, delivery };
          } catch { return result; } // Decision already committed; retained intent remains retryable.
        } })(req, res, next);
    }).catch(next);
  });
  router.post("/admin/payments/:id/notifications/:deliveryId/retry", (req, res, next) => {
    void dependencies().then(async ([{ requireAuth, readBearerToken }, service]) => {
      const { id, deliveryId } = z.object({ id: z.string().uuid(), deliveryId: z.string().uuid() }).strict().parse(req.params);
      empty.parse(req.query); empty.parse(req.body);
      const tokenHash = createHash("sha256").update(readBearerToken(req)).digest("hex");
      return requireAuth(PERMISSIONS.PAYMENTS_MANAGE, async ({ tx }) => {
        const payment = await service.getAdminPayment(tx, id);
        if (!payment.delivery || payment.delivery.id !== deliveryId) throw new ApiError("FORBIDDEN");
        return payment.delivery;
      }, { activity: "interactive", afterCommit: async () => {
        const email = await sender();
        if (!email) throw new ApiError("DELIVERY_UNAVAILABLE");
        const [{ withSession }, { sendPaymentOutcome }] = await Promise.all([
          import("../../lib/prisma.js"), import("../notifications/payment-outcomes.service.js"),
        ]);
        return sendPaymentOutcome(work => withSession(tokenHash, tx => work(tx)), id, email, deliveryId);
      } })(req, res, next);
    }).catch(next);
  });
}
