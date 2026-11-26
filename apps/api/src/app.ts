import {registerChurnRoutes} from "./modules/churn/churn.routes.js";
import {readLocalSignedDocument} from "./modules/documents/local-storage.js";
import express, { type Express, type Router } from "express";
import helmet from "helmet";
import { z } from "zod";
import { createRateLimiters, type RateLimiters } from "./middleware/rate-limit.js";
import { errorHandler } from "./middleware/error-handler.js";
import { registerAuthRoutes } from "./modules/auth/auth.routes.js";
import { registerAdminAuthRoutes } from "./modules/auth/admin-auth.routes.js";
import { registerRegistrationRoutes } from "./modules/registration/registration.routes.js";
import { registerAssessmentRoutes } from "./modules/assessment/assessment.routes.js";
import { registerStudentHomeRoutes } from "./modules/student-home/student-home.routes.js";
import { registerStudentProfileRoutes } from "./modules/student-profile/student-profile.routes.js";
import { registerAdminStudentsRoutes } from "./modules/student-profile/admin-students.routes.js";
import { registerEnrollmentRoutes } from "./modules/enrollment/enrollment.routes.js";
import { registerPaymentReceiptRoutes } from "./modules/enrollment/payment-receipts.routes.js";
import { registerPaymentRoutes } from "./modules/payments/payment.routes.js";
import { registerPaymentOutcomeRoutes } from "./modules/notifications/payment-outcomes.routes.js";
import { registerAdminDeliveryRoutes } from "./modules/notifications/admin-deliveries.routes.js";
import { registerRenewalReceiptRoutes } from "./modules/enrollment/renewal-receipts.routes.js";
import { registerRenewalRoutes } from "./modules/enrollment/renewal.routes.js";
import { registerModuleProgressRoutes } from "./modules/enrollment/module-progress.routes.js";
import { registerTrainingAdminRoutes } from "./modules/enrollment/training-admin.routes.js";
import { registerSchedulingRoutes } from "./modules/scheduling/scheduling.routes.js";
import { registerAttendanceRoutes } from "./modules/attendance/attendance.routes.js";
import { registerAbsenceEvidenceRoutes } from "./modules/attendance/absence-evidence.routes.js";
import type { RegistrationOperations } from "./modules/registration/registration.controller.js";
import type { RegistrationDocumentOperations, RegistrationSubmissionOperations } from "./modules/registration/registration-submission.controller.js";
import type { AssessmentOperations } from "./modules/assessment/assessment.controller.js";
import type { RegistrationStorage } from "./modules/documents/storage.js";
import type { AssessmentEmailSender } from "./lib/email.js";

/** Server-owned configuration; no runtime environment/database access on import. */
export type AppOptions = Readonly<{
  trustProxy?: false | string[];
  production?: boolean;
  registration?: RegistrationOperations;
  registrationSubmission?: RegistrationSubmissionOperations;
  registrationDocuments?: RegistrationDocumentOperations;
  assessment?: AssessmentOperations;
  assessmentStorage?: RegistrationStorage;
  paymentReceiptStorage?: RegistrationStorage;
  absenceEvidenceStorage?: RegistrationStorage;
  profilePhotoStorage?: RegistrationStorage;
  assessmentEmail?: AssessmentEmailSender;
  paymentOutcomeEmail?: AssessmentEmailSender;
}>;

/** Application plus versioned router and stores for later auth registration and shutdown. */
export type AppRuntime = Readonly<{
  app: Express;
  router: Router;
  rateLimiters: RateLimiters;
  close: () => void;
}>;

/**
 * Construct the API security boundary without listening or connecting to a database.
 * @param options Trusted proxy/header configuration and optional server-owned registration
 * backend injection; never derive options from request data.
 * @returns App, /api/v1 router and limiter cleanup; call close at teardown.
 * @throws Framework/configuration errors; never pass client-controlled options.
 * @remarks Global quota precedes bounded JSON parsing; Helmet covers parser/404 errors.
 * Auth routes use the application's sensitive limiters and load their dependencies on request. Protected
 * work must use requireAuth's server-selected activity mode; no heartbeat is mounted.
 * Registration loads its independent configured capability service on valid requests only.
 */
export function createApp(options: AppOptions = {}): AppRuntime {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", options.trustProxy ?? false);
  app.set("query parser", "simple");
  const rateLimiters = createRateLimiters();
  app.use(helmet({
    contentSecurityPolicy: { useDefaults: false, directives: {
      defaultSrc: ["'none'"], baseUri: ["'none'"], frameAncestors: ["'none'"],
      formAction: ["'none'"], objectSrc: ["'none'"],
    } },
    strictTransportSecurity: options.production === true
      ? { maxAge: 31_536_000, includeSubDomains: true } : false,
  }));
  app.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  app.use(rateLimiters.globalIp);
  app.use(express.json({ limit: 10 * 1024, strict: true }));
  const router = express.Router();
  /** GET /api/v1/health: empty params/query schema, static liveness JSON, no DB I/O.
   * Extra query fields are stripped; validation errors reach the safe error handler.
   * This is not readiness or authentication and does not establish/renew a session. */
  router.get("/health", (req, res, next) => {
    try {
      z.object({}).strip().parse(req.params);
      z.object({}).strip().parse(req.query);
      res.json({ status: "ok" });
    } catch (error) { next(error); }
  });
  if(process.env.OAK_OFFLINE === "1" && process.env.NODE_ENV === "development") {
    router.get("/offline-document",(req,res,next)=>{
      void readLocalSignedDocument(req.query.token).then(result=>{
        res.setHeader("Content-Type",result.mimeType);
        res.setHeader("Content-Disposition","inline");
        res.send(result.bytes);
      }).catch(next);
    });
  }
  registerAuthRoutes(router, rateLimiters);
  registerAdminAuthRoutes(router, rateLimiters);
  registerRegistrationRoutes(router, rateLimiters, options.registration,
    { submission: options.registrationSubmission, documents: options.registrationDocuments });
  registerAssessmentRoutes(router, options.assessmentStorage, options.assessment, options.assessmentEmail);
  registerStudentHomeRoutes(router);
  registerStudentProfileRoutes(router, options.profilePhotoStorage);
  registerAdminStudentsRoutes(router);
  registerEnrollmentRoutes(router);
  registerPaymentReceiptRoutes(router, options.paymentReceiptStorage);
  registerPaymentRoutes(router, options.paymentOutcomeEmail);
  registerPaymentOutcomeRoutes(router);
  registerAdminDeliveryRoutes(router);
  registerTrainingAdminRoutes(router);
  registerChurnRoutes(router);
  registerModuleProgressRoutes(router);
  registerRenewalRoutes(router);
  registerRenewalReceiptRoutes(router, options.paymentReceiptStorage);
  registerSchedulingRoutes(router);
  registerAttendanceRoutes(router);
  registerAbsenceEvidenceRoutes(router, options.absenceEvidenceStorage);
  app.use("/api/v1", router);
  app.use((_req, res) => { res.status(404).json({ message: "Resource not found." }); });
  app.use(errorHandler);
  return { app, router, rateLimiters, close: () => rateLimiters.shutdown() };
}
