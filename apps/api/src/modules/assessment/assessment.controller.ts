import type { Request, RequestHandler } from "express";
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { PERMISSIONS } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { requireAuth } from "../../middleware/require-auth.js";
import { readAdminToken } from "../auth/admin-auth.controller.js";
import type { RegistrationStorage } from "../documents/storage.js";
import type { AssessmentEmailSender } from "../../lib/email.js";
import { withSession } from "../../lib/prisma.js";
import { sendPendingAssessmentNotification, type AssessmentNotificationDatabase } from "./notifications.service.js";
import type { AssessmentDecisionResponse, ScheduleTrialResponse } from "@oak/shared";
import {
  assessmentDecisionSchema,
  listRegistrationsQuerySchema,
  registrationDocumentParamsSchema,
  registrationParamsSchema,
  retryNotificationParamsSchema,
  scheduleTrialSchema,
  type AssessmentDecisionInput,
  type ListRegistrationsQuery,
  type ScheduleTrialInput,
} from "./assessment.schemas.js";
import {
  getRegistrationDetail,
  getRegistrationDocumentSignedUrl,
  listRegistrations,
  recordAssessmentDecision,
  retryAssessmentNotification,
  scheduleTrial,
} from "./assessment.service.js";

/** Injectable assessment operations for testing or server wiring. */
export type AssessmentOperations = Readonly<{
  listRegistrations?: (tx: Prisma.TransactionClient, query: ListRegistrationsQuery) => ReturnType<typeof listRegistrations>;
  getRegistrationDetail?: (tx: Prisma.TransactionClient, applicationId: string) => ReturnType<typeof getRegistrationDetail>;
  getRegistrationDocumentSignedUrl?: (
    tx: Prisma.TransactionClient,
    applicationId: string,
    documentId: string,
    storage: RegistrationStorage,
  ) => ReturnType<typeof getRegistrationDocumentSignedUrl>;
  scheduleTrial?: (
    tx: Prisma.TransactionClient,
    applicationId: string,
    input: ScheduleTrialInput,
    adminId: string,
  ) => ReturnType<typeof scheduleTrial>;
  recordAssessmentDecision?: (
    tx: Prisma.TransactionClient,
    applicationId: string,
    input: AssessmentDecisionInput,
    adminId: string,
  ) => ReturnType<typeof recordAssessmentDecision>;
  retryNotification?: (
    tx: Prisma.TransactionClient,
    applicationId: string,
    deliveryId: string,
    adminId: string,
    emailSender: AssessmentEmailSender,
  ) => ReturnType<typeof retryAssessmentNotification>;
}>;

/**
 * Controller factory for Administrator registration and assessment endpoints.
 * All endpoints enforce:
 * - Role permission STUDENTS_MANAGE (Admin).
 * - Background session activity classification (preserves idle timeout semantics).
 * - Dual token extraction via readAdminToken (supports HttpOnly cookie and BFF Bearer header).
 * - Safe response projections excluding passwords, tokens, object keys, and raw SQL rows.
 */
export function createAssessmentControllers(
  getStorage: () => Promise<RegistrationStorage>,
  operations: AssessmentOperations = {},
  getEmailSender?: () => Promise<AssessmentEmailSender | undefined>,
) {
  const listFn = operations.listRegistrations ?? listRegistrations;
  const detailFn = operations.getRegistrationDetail ?? getRegistrationDetail;
  const docFn = operations.getRegistrationDocumentSignedUrl ?? getRegistrationDocumentSignedUrl;
  const scheduleFn = operations.scheduleTrial ?? scheduleTrial;
  const decisionFn = operations.recordAssessmentDecision ?? recordAssessmentDecision;
  const retryFn = operations.retryNotification ?? retryAssessmentNotification;

  async function sendCommittedNotification<Result extends ScheduleTrialResponse | AssessmentDecisionResponse>(
    result: Result,
    req: Request,
    adminId: string,
  ): Promise<Result> {
    try {
      const emailSender = await getEmailSender?.();
      if (!emailSender) return result;
      const tokenHash = createHash("sha256").update(readAdminToken(req), "utf8").digest("hex");
      const database: AssessmentNotificationDatabase = work => withSession(tokenHash, tx => work(tx));
      const delivery = await sendPendingAssessmentNotification(
        database, result.delivery.id, adminId, emailSender, result.applicationId,
      );
      return { ...result, delivery: { id: delivery.deliveryId, state: delivery.state } };
    } catch {
      // The business change is already committed. Preserve its receipt and Pending
      // state if configuration, session revalidation or outcome persistence fails;
      // the stored intent remains available through the existing explicit retry.
      return result;
    }
  }

  const listRegistrationsHandler: RequestHandler = (req, res, next) => {
    const query = listRegistrationsQuerySchema.parse(req.query);
    const handler = requireAuth(
      PERMISSIONS.STUDENTS_MANAGE,
      async ({ tx }) => listFn(tx, query),
      { activity: "background", readToken: readAdminToken },
    );
    handler(req, res, next);
  };

  const getRegistrationDetailHandler: RequestHandler = (req, res, next) => {
    const { id } = registrationParamsSchema.parse(req.params);
    const handler = requireAuth(
      PERMISSIONS.STUDENTS_MANAGE,
      async ({ tx }) => detailFn(tx, id),
      { activity: "background", readToken: readAdminToken },
    );
    handler(req, res, next);
  };

  const getRegistrationDocumentSignedUrlHandler: RequestHandler = (req, res, next) => {
    const { id, documentId } = registrationDocumentParamsSchema.parse(req.params);
    const handler = requireAuth(
      PERMISSIONS.STUDENTS_MANAGE,
      async ({ tx }) => {
        const storage = await getStorage();
        return docFn(tx, id, documentId, storage);
      },
      { activity: "background", readToken: readAdminToken },
    );
    handler(req, res, next);
  };

  const scheduleTrialHandler: RequestHandler = (req, res, next) => {
    const { id } = registrationParamsSchema.parse(req.params);
    const input = scheduleTrialSchema.parse(req.body);
    let adminId = "";
    const handler = requireAuth(
      PERMISSIONS.STUDENTS_MANAGE,
      async ({ tx, user }) => {
        adminId = user.id;
        return scheduleFn(tx, id, input, user.id);
      },
      { activity: "background", readToken: readAdminToken,
        afterCommit: result => sendCommittedNotification(result, req, adminId) },
    );
    handler(req, res, next);
  };

  const recordAssessmentDecisionHandler: RequestHandler = (req, res, next) => {
    const { id } = registrationParamsSchema.parse(req.params);
    const input = assessmentDecisionSchema.parse(req.body);
    let adminId = "";
    const handler = requireAuth(
      PERMISSIONS.STUDENTS_MANAGE,
      async ({ tx, user }) => {
        adminId = user.id;
        return decisionFn(tx, id, input, user.id);
      },
      { activity: "background", readToken: readAdminToken,
        afterCommit: result => sendCommittedNotification(result, req, adminId) },
    );
    handler(req, res, next);
  };

  const retryNotificationHandler: RequestHandler = (req, res, next) => {
    const { id, deliveryId } = retryNotificationParamsSchema.parse(req.params);
    const handler = requireAuth(
      PERMISSIONS.STUDENTS_MANAGE,
      async ({ tx, user }) => {
        const emailSender = await getEmailSender?.();
        if (!emailSender) {
          throw new ApiError("DELIVERY_UNAVAILABLE");
        }
        return retryFn(tx, id, deliveryId, user.id, emailSender);
      },
      { activity: "background", readToken: readAdminToken },
    );
    handler(req, res, next);
  };

  return {
    listRegistrations: listRegistrationsHandler,
    getRegistrationDetail: getRegistrationDetailHandler,
    getRegistrationDocumentSignedUrl: getRegistrationDocumentSignedUrlHandler,
    scheduleTrial: scheduleTrialHandler,
    recordAssessmentDecision: recordAssessmentDecisionHandler,
    retryNotification: retryNotificationHandler,
  };
}
