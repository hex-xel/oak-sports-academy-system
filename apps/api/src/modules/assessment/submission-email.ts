import { createHash, randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { PERMISSIONS } from "@oak/shared";
import { z } from "zod";
import { withSession } from "../../lib/prisma.js";
import { requireAuth } from "../../middleware/require-auth.js";
import { ApiError } from "../../middleware/error-handler.js";
import { readAdminToken } from "../auth/admin-auth.controller.js";
import { appendAudit } from "../audit/audit.service.js";
import type { AssessmentEmailSender } from "../../lib/email.js";
import type { AssessmentNotificationDatabase } from "./notifications.service.js";
import { composeSubmissionEmail, type SubmissionEmailContext } from "../registration/submission-email.js";

/** Claim a retry in a committed Admin transaction, then send and persist provider acceptance. */
export async function retryRegistrationReceiptEmail(database: AssessmentNotificationDatabase, applicationId: string, sender: AssessmentEmailSender) {
  const lease = randomUUID();
  const [mail] = await database(async tx => {
    const rows = await tx.$queryRaw<SubmissionEmailContext[]>`
      SELECT * FROM public.oak_admin_submission_email_claim_v2(${applicationId}::uuid,${lease}::uuid)`;
    if (rows.length) await appendAudit(tx, {
      userId: (await tx.$queryRaw<Array<{ id: string }>>`SELECT public.oak_current_user_id() AS id`)[0]!.id,
      action: "REGISTRATION_RECEIPT_EMAIL_RETRY", targetEntity: "RegistrationApplication", targetId: applicationId,
      payload: { lease },
    });
    return rows;
  });
  if (mail) {
    let provider: string | null = null;
    try { provider = (await sender(composeSubmissionEmail(applicationId, mail))).providerId; }
    catch { /* Report the durable failed state below; registration remains submitted. */ }
    await database(tx => tx.$executeRaw`
      SELECT public.oak_admin_submission_email_result(${applicationId}::uuid,${lease}::uuid,${provider}::text)`);
  }
  return database(async tx => {
    const row = await tx.registrationSubmissionEmail.findUnique({ where: { applicationId }, select: { state: true, attempts: true, acceptedAt: true } });
    if (!row) throw new ApiError("FORBIDDEN");
    return { state: row.state, attempts: row.attempts, acceptedAt: row.acceptedAt?.toISOString() ?? null };
  });
}

/** Build the Admin-only receipt retry route; provider I/O occurs after session transaction commit. */
export function createReceiptEmailRetry(getSender: () => Promise<AssessmentEmailSender | undefined>): RequestHandler {
  return (req, res, next) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    z.object({}).strict().parse(req.body);
    requireAuth(PERMISSIONS.STUDENTS_MANAGE, async ({ user }) => {
      if (user.role !== "ADMIN") throw new ApiError("FORBIDDEN");
      return { state: "PENDING", attempts: 0, acceptedAt: null as string | null };
    }, { readToken: readAdminToken, activity: "interactive", afterCommit: async () => {
      const sender = await getSender();
      if (!sender) throw new ApiError("DELIVERY_UNAVAILABLE");
      const hash = createHash("sha256").update(readAdminToken(req), "utf8").digest("hex");
      return retryRegistrationReceiptEmail(work => withSession(hash, tx => work(tx)), id, sender);
    } })(req, res, next);
  };
}
