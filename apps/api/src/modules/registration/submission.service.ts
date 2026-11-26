import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import type { AssessmentEmailSender } from "../../lib/email.js";
import { composeSubmissionEmail, type SubmissionEmailContext } from "./submission-email.js";
import type { RegistrationAgreementsRequest, RegistrationAgreementsResponse, RegistrationReceipt, RegistrationSubmitRequest } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { hashAuditPayload } from "../audit/audit.service.js";
import { withRegistration } from "./capability.js";
import { registrationAgreementsSchema, registrationSubmitSchema } from "./registration.schemas.js";

/**
 * Compose consent and final submission under the separate verified applicant capability.
 * @param client Restricted runtime Prisma dependency; optional injection for guarded tests.
 * @param sendEmail Optional transactional sender; production composition supplies it.
 * @returns Agreement recording and atomic idempotent finalization, not mounted HTTP routes.
 * @throws Safe validation/proof/conflict errors; database/audit failures roll back and propagate
 * to the application's safe error handler. No raw diagnostic logging is performed.
 * @remarks Email dispatch follows submission commit and uses a durable, leased delivery record.
 * SQL owns Manila submission time, age, guardian checks and current document binding.
 */
export function createRegistrationSubmissionService(client?: PrismaClient, sendEmail?: AssessmentEmailSender) {
  return Object.freeze({
    /**
     * Record only the approved three agreements before any profile/file transmission.
     * @param token Current verified registration proof.
     * @param input Strict approved agreement DTO with stable operation ID for retry.
     * @returns Original server-generated consent ID/time on identical replay; no PII.
     * @throws Validation/proof/conflict errors; audit/database errors roll back the record.
     * @remarks New operations create newer evidence; uploads/finalize must use current consent.
     */
    async agreements(token: string, input: RegistrationAgreementsRequest): Promise<RegistrationAgreementsResponse> {
      const request = registrationAgreementsSchema.parse(input);
      return withRegistration(token, true, async tx => {
        const audit = hashAuditPayload({ operationId: request.operationId, policyVersion: request.policyVersion });
        const rows = await tx.$queryRaw<Array<{ outcome: string; consentId: string | null; acceptedAt: Date | null }>>`
          SELECT * FROM public.oak_registration_agreements(${request.operationId}::uuid,${request.policyVersion},
            ${request.waiver},${request.fitness},${request.terms},${audit})`;
        const row = rows[0];
        if (rows.length !== 1 || row?.outcome !== "OK" || !row.consentId || !row.acceptedAt) throw new ApiError("REGISTRATION_CONFLICT");
        return { consentId: row.consentId, acceptedAt: row.acceptedAt.toISOString() };
      }, client);
    },
    /**
     * Finalize the profile, owned documents and current consent once. Version 2 requires both ID sides.
     * @param token Current verified registration proof, never an application ID/login bearer.
     * @param input Strict complete DTO; no caller age, lifecycle state, storage key or timestamps.
     * @returns Stable New receipt; identical operation/payload retries do not mutate or re-audit.
     * @throws Validation errors for impossible/future DOB or guardian rules; conflicts for stale,
     * missing/foreign/unclean documents or changed replay. Audit/database failures roll back all.
     * @remarks Canonical request digest is private; audit hashes contain technical metadata only.
     * Capture SQL's Manila date once on first successful submission; replay preserves that date.
     */
    async submit(token: string, input: RegistrationSubmitRequest): Promise<RegistrationReceipt> {
      const request = registrationSubmitSchema.parse(input);
      if (request.documentVersion === 2 && !request.validIdBackDocumentId) throw new ApiError("VALIDATION_ERROR");
      // JSON round-trip drops optional undefined values before deterministic hashing/SQL JSONB.
      const profile: unknown = JSON.parse(JSON.stringify(request.profile));
      const digest = hashAuditPayload({ profile, consentId: request.consentId,
        photoDocumentId: request.photoDocumentId, validIdDocumentId: request.validIdDocumentId,
        ...(request.trialSlot ? { trialSlot: request.trialSlot } : {}),
        ...(request.validIdBackDocumentId ? { validIdBackDocumentId: request.validIdBackDocumentId } : {}),
        ...(request.documentVersion ? { documentVersion: request.documentVersion } : {}) });
      const lease = randomUUID();
      const committed = await withRegistration(token, true, async (tx, identity) => {
        // Slot edits and reciprocal conflict checks take this lock before application rows.
        if(request.trialSlot) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0))`;
        const application = await tx.registrationApplication.findUnique({
          where: { id: identity.applicationId }, select: { workflowVersion: true },
        });
        if (application?.workflowVersion === 2 &&
          (!request.trialSlot || request.documentVersion !== 2 || !request.validIdBackDocumentId)) {
          throw new ApiError("VALIDATION_ERROR");
        }
        const audit = hashAuditPayload({ operationId: request.operationId, consentId: request.consentId });
        const rows = await tx.$queryRaw<Array<{ outcome: string; receiptId: string | null; submittedAt: Date | null }>>`
          SELECT * FROM public.oak_registration_submit(${request.operationId}::uuid,${request.consentId}::uuid,
            ${request.photoDocumentId}::uuid,${request.validIdDocumentId}::uuid,${JSON.stringify(profile)}::jsonb,${digest},${audit})`;
        const row = rows[0];
        if (row?.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
        if (rows.length !== 1 || row?.outcome !== "OK" || !row.receiptId || !row.submittedAt) throw new ApiError("REGISTRATION_CONFLICT");
        if (request.validIdBackDocumentId) {
          const [back] = await tx.$queryRaw<Array<{ attached: boolean }>>`
            SELECT public.oak_registration_attach_id_back(${request.validIdBackDocumentId}::uuid) AS attached
          `;
          if (!back?.attached) throw new ApiError("REGISTRATION_CONFLICT");
        }
        let scheduled=false;
        if (request.trialSlot) {
          const [reservation] = await tx.$queryRaw<Array<{ outcome: string }>>`
            SELECT * FROM public.oak_registration_schedule_trial(
              ${request.trialSlot.id}::uuid, ${request.trialSlot.version}::integer)
          `;
          if (reservation?.outcome === "UNAVAILABLE") throw new ApiError("TRIAL_SLOT_UNAVAILABLE");
          if (!["OK","LEGACY"].includes(reservation?.outcome??"")) throw new ApiError("REGISTRATION_CONFLICT");
          scheduled=reservation?.outcome==="OK";
        }
        const [mail] = request.trialSlot ? await tx.$queryRaw<SubmissionEmailContext[]>`
          SELECT * FROM public.oak_registration_submission_email_v2(${sendEmail ? lease : null}::uuid)
        ` : [];
        return { receipt: { receiptId: row.receiptId, status: scheduled ? "Free Trial Scheduled" as const : "New" as const, submittedAt: row.submittedAt.toISOString() }, mail };
      }, client);
      if (committed.mail && sendEmail) {
        let provider: string | null = null;
        try { provider = (await sendEmail(composeSubmissionEmail(committed.receipt.receiptId, committed.mail))).providerId; }
        catch { /* The committed registration remains successful; identical submit retries can retry delivery. */ }
        try {
          await withRegistration(token, true, tx => tx.$executeRaw`
            SELECT public.oak_registration_submission_email_result(${lease}::uuid,${provider}::text)
          `, client);
        } catch { /* The lease expires if receipt persistence fails after the provider call. */ }
      }
      return committed.receipt;
    },
  });
}
