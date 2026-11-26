import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import type { RegistrationDocumentResponse } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { hashAuditPayload } from "../audit/audit.service.js";
import { withRegistration } from "../registration/capability.js";
import { validateRegistrationImage, type ImageInput } from "./image-validation.js";
import type { RegistrationStorage } from "./storage.js";

const uploadSchema = z.object({ operationId: z.string().uuid(), consentId: z.string().uuid(),
  slot: z.enum(["photo2x2", "validId", "validIdBack"]) }).strict();

/** Applicant upload metadata; content must be separately supplied as an actual bounded buffer. */
export type RegistrationUpload = z.infer<typeof uploadSchema>;

/** Trusted backend dependencies; never derive a storage client/database URL from a request. */
export type RegistrationDocumentOptions = Readonly<{ storage: RegistrationStorage; client?: PrismaClient }>;

/**
 * Compose validated-image staging with verified registration/consent and owned compensation.
 * @param options Restricted Prisma dependency plus backend-only private Storage adapter.
 * @returns Upload operation and scoped pending-attempt cleanup, without mounting HTTP routes.
 * @throws Safe API/image errors; database failures reach the application's safe error handler.
 * @remarks No external I/O inside DB transactions. Only the creator uploads; matching Ready
 * replay returns its receipt. Ambiguous Pending replay conflicts instead of overwriting.
 * Failed cleanup is retained as metadata, not falsely described as transactional rollback.
 */
export function createRegistrationDocumentService(options: RegistrationDocumentOptions) {
  async function authorize(token: string, input: RegistrationUpload): Promise<void> {
    const request = uploadSchema.parse(input);
    await withRegistration(token, true, async (tx, identity) => {
      const application = await tx.registrationApplication.findUnique({ where: { id: identity.applicationId }, select: { stage: true } });
      if (application?.stage !== "DRAFT") throw new ApiError("REGISTRATION_CONFLICT");
      const latest = await tx.consentEvidence.findFirst({ where: { applicationId: identity.applicationId, policyVersion: "registration-2026-11-06",
        waiver: true, fitness: true, terms: true }, orderBy: [{ acceptedAt: "desc" }, { id: "desc" }], select: { id: true } });
      if (latest?.id !== request.consentId) throw new ApiError("REGISTRATION_CONFLICT");
    }, options.client);
  }
  async function cleanup(token: string, documentId: string): Promise<void> {
    const key = await withRegistration(token, true, async tx => {
      const rows = await tx.$queryRaw<Array<{ key: string | null }>>`
        SELECT public.oak_registration_document_cleanup(${documentId}::uuid) AS key`;
      return rows[0]?.key ?? null;
    }, options.client);
    if (key) await options.storage.remove(key);
  }
  return Object.freeze({
    /**
     * Confirm proof/current consent before the route buffers binary content.
     * @param token Current verified registration proof.
     * @param input Strict operation/consent/slot metadata; no image or profile.
     * @returns Completion only, with no personal data or storage key.
     * @throws Safe proof/conflict/validation errors. Upload rechecks after this preflight.
     */
    authorizeUpload: authorize,
    /**
     * Stage one validated image; return only its Ready receipt after Storage and DB acknowledgement.
     * @param token Current verified registration proof, never an ordinary login token.
     * @param input Strict operation/consent/slot metadata; no application ID or object key.
     * @param content Untrusted actual bytes and MIME/filename declarations.
     * @returns Safe Ready receipt; no object key, checksum, URL or personal data.
     * @throws Safe proof/conflict/validation errors, or INTERNAL_ERROR on uncertain provider failure.
     * @remarks Authorize/verify consent before decoding; recheck proof/consent before reserve/Ready.
     */
    async upload(token: string, input: RegistrationUpload, content: ImageInput): Promise<RegistrationDocumentResponse> {
      const request = uploadSchema.parse(input);
      await authorize(token, request);
      const image = await validateRegistrationImage(content);
      const slots = { photo2x2: "PHOTO_2X2", validId: "VALID_ID", validIdBack: "VALID_ID_BACK" } as const;
      const slot = slots[request.slot];
      const reservation = await withRegistration(token, true, async tx => {
        // Prisma binds JS integers as int8. Explicit casts match the int4 SQL signature;
        // otherwise PostgreSQL reports 42883: document_prepare(...bigint,bigint,bigint...).
        const rows = await tx.$queryRaw<Array<{ outcome: string; documentId: string | null; objectKey: string | null }>>`
          SELECT * FROM public.oak_registration_document_prepare(${randomUUID()}::uuid,${request.operationId}::uuid,
            ${request.consentId}::uuid,${slot},${image.mimeType},${image.byteSize}::integer,${image.width}::integer,${image.height}::integer,${image.checksum})`;
        if (rows.length !== 1 || !rows[0]?.documentId || !rows[0].objectKey || !["OK", "READY"].includes(rows[0].outcome)) {
          throw new ApiError("REGISTRATION_CONFLICT");
        }
        return { ...rows[0], documentId: rows[0].documentId, objectKey: rows[0].objectKey };
      }, options.client);
      const receipt: RegistrationDocumentResponse = { documentId: reservation.documentId, slot: request.slot, state: "Ready" };
      if (reservation.outcome === "READY") return receipt;
      try {
        await options.storage.upload(reservation.objectKey, image);
        const ready = await withRegistration(token, true, async tx => {
          const audit = hashAuditPayload({ documentId: reservation.documentId, slot: request.slot, byteSize: image.byteSize });
          const rows = await tx.$queryRaw<Array<{ ready: boolean }>>`
            SELECT public.oak_registration_document_ready(${reservation.documentId}::uuid,${audit}) AS ready`;
          return rows.length === 1 && rows[0]?.ready === true;
        }, options.client);
        if (!ready) throw new ApiError("REGISTRATION_CONFLICT");
        return receipt;
      } catch (error) {
        // If Ready committed but its acknowledgement was lost, SQL refuses compensation.
        // If proof/DB/delete fails, the Pending record remains for later scoped reconciliation.
        try { await cleanup(token, reservation.documentId); } catch { /* Durable metadata retains the exact key. */ }
        if (error instanceof ApiError) throw error;
        throw new ApiError("INTERNAL_ERROR");
      }
    },
    /**
     * Retry compensation only for this verified owner's non-Ready attempt.
     * @param token Current verified proof; expired proof never gets a privileged cleanup fallback.
     * @param documentId Attempt UUID, checked in SQL against current application and Pending state.
     * @returns Completion; no keys/URLs. Unknown, other-owner or Ready/Attached IDs are no-ops.
     * @throws Safe proof/Storage errors; DB failures propagate to safe handling.
     * @remarks Retains cleanupPending metadata to track late provider writes; never deletes rows.
     */
    async cleanupPending(token: string, documentId: string): Promise<void> {
      await cleanup(token, z.string().uuid().parse(documentId));
    },
  });
}
