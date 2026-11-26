import { getOwnFreeTrialResult } from "./student-result.js";
import { createReceiptEmailRetry } from "./submission-email.js";
import { assessmentIntervalConflicts, createSaveAdminTrialSlot, createRetryTrialChangeEmails, listAdminTrialSlots, previewTrialSlotChange } from "./trial-slots.js";
import { cleanDevRetentionCase, listDevRetentionCases } from "./dev-retention.js";
import { correctRegistrationIdentity } from "./identity-correction.js";
import type { Router } from "express";
import { PERMISSIONS } from "@oak/shared";
import type { RegistrationStorage } from "../documents/storage.js";
import type { AssessmentEmailSender } from "../../lib/email.js";
import {
  createAssessmentControllers,
  type AssessmentOperations,
} from "./assessment.controller.js";

/**
 * Mount Administrator registration review and assessment routes.
 * 
 * Routes:
 * - GET /admin/registrations: Paginated, filtered list of submitted registrations.
 * - GET /admin/registrations/:id: Ordered detail view of a single submitted registration.
 * - GET /admin/registrations/:id/documents/:documentId: Short-lived signed URL for private document review.
 * - POST /admin/registrations/:id/trial: Versioned trial schedule creation and notification dispatch.
 * - POST /admin/registrations/:id/decision: Versioned assessment approval or rejection and notification dispatch.
 * - POST /admin/registrations/:id/emails/:deliveryId/retry: Explicit bounded retry of a failed or pending notification.
 * 
 * Security and Boundary Guarantees:
 * - Guarded by requireAuth(PERMISSIONS.STUDENTS_MANAGE) - Admins only, Students receive 403.
 * - Background session activity classification prevents passive review from renewing idle timeout.
 * - Dual token support (HttpOnly cookie or BFF Bearer) via readAdminToken.
 * - Lazy Storage and Email initialization preserves environment-free createApp construction contract.
 * 
 * @param router Versioned application router (/api/v1).
 * @param injectedStorage Optional storage adapter for testing or pre-configured environments.
 * @param operations Optional mock/injected assessment operations.
 * @param injectedEmailSender Optional assessment email sender for testing.
 */
export function registerAssessmentRoutes(
  router: Router,
  injectedStorage?: RegistrationStorage,
  operations?: AssessmentOperations,
  injectedEmailSender?: AssessmentEmailSender,
): void {
  let resolvedStorage: RegistrationStorage | undefined;
  let resolvedEmailSender: AssessmentEmailSender | undefined;

  async function getStorage(): Promise<RegistrationStorage> {
    if (injectedStorage) return injectedStorage;
    if (!resolvedStorage) {
      const { parseRegistrationStorageEnv } = await import("../../config/registration-storage-env.js");
      const { createPrivateRegistrationStorage } = await import("../documents/storage.js");
      resolvedStorage = createPrivateRegistrationStorage(parseRegistrationStorageEnv());
    }
    return resolvedStorage;
  }

  async function getEmailSender(): Promise<AssessmentEmailSender | undefined> {
    if (injectedEmailSender) return injectedEmailSender;
    if (!resolvedEmailSender) {
      try {
        const { parseRegistrationEnv } = await import("../../config/registration-env.js");
        const { createAssessmentEmailSender } = await import("../../lib/email.js");
        const env = parseRegistrationEnv();
        resolvedEmailSender = createAssessmentEmailSender(env);
      } catch {
        return undefined;
      }
    }
    return resolvedEmailSender;
  }

  const controllers = createAssessmentControllers(getStorage, operations, getEmailSender);

  router.get("/admin/home/totals", (req, res, next) => {
    void Promise.all([import("../../middleware/require-auth.js"), import("./assessment.service.js")])
      .then(([{ requireAuth }, { countAdminHomeQueues }]) =>
        requireAuth(PERMISSIONS.STUDENTS_MANAGE | PERMISSIONS.PAYMENTS_MANAGE | PERMISSIONS.ATTENDANCE_MANAGE | PERMISSIONS.PACKAGES_MANAGE,
          ({ tx }) => countAdminHomeQueues(tx), { activity: "background" })(req, res, next))
      .catch(next);
  });
  router.get("/admin/dev-retention", listDevRetentionCases);
  router.get("/admin/trial-slots", listAdminTrialSlots);
  router.get("/admin/assessment-conflicts", assessmentIntervalConflicts);
  router.post("/admin/trial-slots", createSaveAdminTrialSlot(getEmailSender));
  router.get("/admin/trial-slots/:id/change-preview", previewTrialSlotChange);
  router.post("/admin/trial-slots/:id/change-emails/retry", createRetryTrialChangeEmails(getEmailSender));
  router.post("/admin/dev-retention", cleanDevRetentionCase);
  router.get("/student/free-trial-result", getOwnFreeTrialResult);
  router.get("/admin/registrations", controllers.listRegistrations);
  router.get("/admin/registrations/:id", controllers.getRegistrationDetail);
  router.patch("/admin/registrations/:id", correctRegistrationIdentity);
  router.get("/admin/registrations/:id/documents/:documentId", controllers.getRegistrationDocumentSignedUrl);
  router.post("/admin/registrations/:id/trial", controllers.scheduleTrial);
  router.post("/admin/registrations/:id/submission-email/retry", createReceiptEmailRetry(getEmailSender));
  router.post("/admin/registrations/:id/decision", controllers.recordAssessmentDecision);
  router.post("/admin/registrations/:id/emails/:deliveryId/retry", controllers.retryNotification);
}
