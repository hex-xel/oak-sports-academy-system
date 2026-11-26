import type { Router } from "express";
import { z } from "zod";
import { PERMISSIONS } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { enrollmentHistoryQuerySchema } from "./enrollment.schemas.js";

const activity = z.enum(["background", "interactive"]).default("background");
const catalogQuery = z.object({ activity }).strict();
const historyQuery = enrollmentHistoryQuerySchema.extend({ activity });
const emptyQuery = z.object({}).strict();

/**
 * Mount Student-only offer, immutable checkout, Pending submission and own history routes.
 * @param router Existing /api/v1 router with global JSON/quota/no-store/error boundaries.
 * @returns Nothing; dependencies load on requests without database I/O at app construction.
 * @throws Safe validation/auth/business errors through next; output sends only after commit.
 * @remarks Reads default to background; explicit refresh and successful mutations renew
 * idle validity in their verified transaction. No Admin decisions or activation are mounted.
 */
export function registerEnrollmentRoutes(router: Router): void {
  const dependencies = () => Promise.all([
    import("../../middleware/require-auth.js"), import("./enrollment.service.js"), import("./enrollment.destinations.js"),
  ]);
  const destinationOrNull = (read: () => import("@oak/shared").PaymentDestinationSnapshot) => {
    try { return read(); } catch (error) {
      if (error instanceof ApiError && error.code === "PAYMENT_DESTINATION_UNAVAILABLE") return null;
      throw error;
    }
  };
  router.get("/student/training/offers", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service, { readPaymentDestination }]) => {
      const query = catalogQuery.parse(req.query);
      return requireAuth(PERMISSIONS.TRAINING_SELF, async ({ tx, user }) => {
        const offers = await service.listOffers(tx);
        const expiredEnrollmentDeadlineAt = await service.readExpiredEnrollmentDeadline(tx, user.id);
        return {
          studentId: user.id, offers, destination: destinationOrNull(readPaymentDestination),
          ...(expiredEnrollmentDeadlineAt ? { expiredEnrollmentDeadlineAt } : {}),
        };
      }, { activity: query.activity })(req, res, next);
    }).catch(next);
  });
  router.post("/student/enrollment/checkouts", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service, { readPaymentDestination }]) => {
      emptyQuery.parse(req.query);
      return requireAuth(PERMISSIONS.TRAINING_SELF, async ({ tx, user }) => {
        if (user.role !== "STUDENT") throw new ApiError("FORBIDDEN");
        return { studentId: user.id, checkout: await service.createCheckout(tx, req.body, readPaymentDestination()) };
      }, { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.post("/student/payments", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service, { readPaymentDestination }]) => {
      emptyQuery.parse(req.query);
      return requireAuth(PERMISSIONS.TRAINING_SELF, async ({ tx, user }) => {
        if (user.role !== "STUDENT") throw new ApiError("FORBIDDEN");
        return { studentId: user.id, payment: await service.submitPayment(tx, req.body, destinationOrNull(readPaymentDestination)) };
      }, { activity: "interactive" })(req, res, next);
    }).catch(next);
  });
  router.get("/student/payments", (req, res, next) => {
    void dependencies().then(([{ requireAuth }, service]) => {
      const query = historyQuery.parse(req.query);
      return requireAuth(PERMISSIONS.SELF_READ, async ({ tx, user }) => ({
        studentId: user.id, ...await service.listPayments(tx, { limit: query.limit,
          ...(query.cursor ? { cursor: query.cursor } : {}) }),
      }), { activity: query.activity })(req, res, next);
    }).catch(next);
  });
}
