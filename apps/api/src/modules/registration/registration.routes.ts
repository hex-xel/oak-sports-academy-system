import type { RequestHandler, Router } from "express";
import { listApplicantTrialSlots } from "../assessment/trial-slots.js";
import type { RateLimiters } from "../../middleware/rate-limit.js";
import type { RegistrationOperations } from "./registration.controller.js";
import type { RegistrationDocumentOperations, RegistrationSubmissionOperations } from "./registration-submission.controller.js";

/**
 * Mount implemented credential/progress, consent, binary upload and finalization routes.
 * @param router Versioned application router.
 * @param limits Application-owned registration quota stores.
 * @param service Optional server-injected test backend; defaults to private configured service.
 * @param extra Optional trusted consent/document backends; never request-controlled.
 * @returns Nothing; adds routes without environment reads, network or DB connection.
 * @throws Framework registration errors; lazy configuration/request failures use safe next.
 * @remarks Keep loaders application-local. Failed configuration is not cached forever;
 * successful construction is reused. No logged-in-session middleware is bypassed/relaxed.
 */
export function registerRegistrationRoutes(router: Router, limits: RateLimiters, service?: RegistrationOperations,
  extra: Readonly<{ submission?: RegistrationSubmissionOperations | undefined; documents?: RegistrationDocumentOperations | undefined }> = {}): void {
  let pendingService: Promise<RegistrationOperations> | undefined;
  const getService = (): Promise<RegistrationOperations> => {
    if (service) return Promise.resolve(service);
    pendingService ??= import("./registration.factory.js").then(module => module.createConfiguredRegistrationService())
      .catch((error: unknown) => { pendingService = undefined; throw error; });
    return pendingService;
  };
  let controllers: Promise<ReturnType<typeof import("./registration.controller.js").createRegistrationControllers>> | undefined;
  function dispatch(name: "start" | "verify" | "resend" | "current"): RequestHandler {
    return (req, res, next) => {
      controllers ??= import("./registration.controller.js").then(module => module.createRegistrationControllers(getService));
      void controllers.then(bundle => bundle[name](req, res, next)).catch(next);
    };
  }
  router.post("/registrations/start", limits.registrationIssueIp, limits.registrationStartEmail, dispatch("start"));
  router.post("/registrations/verify-email", limits.registrationVerifyIp, limits.registrationVerifyProof, dispatch("verify"));
  router.post("/registrations/resend-code", limits.registrationIssueIp, dispatch("resend"));
  router.get("/registrations/current", dispatch("current"));
  router.get("/registrations/trial-slots", limits.registrationWriteIp, listApplicantTrialSlots);
  router.post("/registrations/draft-activity", limits.registrationWriteIp, (req, res, next) => {
    void import("./draft-activity.js").then(({ touchRegistrationDraft }) => touchRegistrationDraft(req, res, next)).catch(next);
  });
  let submissionService: Promise<RegistrationSubmissionOperations> | undefined;
  const getSubmission = (): Promise<RegistrationSubmissionOperations> => {
    if (extra.submission) return Promise.resolve(extra.submission);
    submissionService ??= Promise.all([import("./submission.service.js"), import("../../lib/email.js"), import("../../config/registration-env.js")])
      .then(([module, email, env]) => module.createRegistrationSubmissionService(undefined, email.createAssessmentEmailSender(env.parseRegistrationEnv())))
      .catch((error: unknown) => { submissionService = undefined; throw error; });
    return submissionService;
  };
  let documentsService: Promise<RegistrationDocumentOperations> | undefined;
  const getDocuments = (): Promise<RegistrationDocumentOperations> => {
    if (extra.documents) return Promise.resolve(extra.documents);
    documentsService ??= import("../documents/registration-documents.factory.js").then(module => module.createConfiguredRegistrationDocumentService())
      .catch((error: unknown) => { documentsService = undefined; throw error; });
    return documentsService;
  };
  let submissionControllers: Promise<ReturnType<typeof import("./registration-submission.controller.js").createRegistrationSubmissionControllers>> | undefined;
  function write(name: "agreements" | "upload" | "submit"): RequestHandler {
    return (req, res, next) => {
      submissionControllers ??= import("./registration-submission.controller.js").then(module =>
        module.createRegistrationSubmissionControllers(getSubmission, getDocuments));
      void submissionControllers.then(bundle => bundle[name](req, res, next)).catch(next);
    };
  }
  router.post("/registrations/agreements", limits.registrationWriteIp, write("agreements"));
  router.put("/registrations/documents/:slot", limits.registrationWriteIp, limits.registrationUploadProof, write("upload"));
  router.post("/registrations/submit", limits.registrationWriteIp, write("submit"));
}
