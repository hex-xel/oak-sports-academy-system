import { createHash } from "node:crypto";
import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import { withSession } from "../../lib/prisma.js";
import { ApiError } from "../../middleware/error-handler.js";
import { appendAudit } from "../audit/audit.service.js";
import { validateRegistrationImage, type ImageInput } from "../documents/image-validation.js";
import type { RegistrationStorage } from "../documents/storage.js";

const identity = z.object({ attendanceId: z.string().uuid(), operationId: z.string().uuid(), expectedAttendanceVersion: z.number().int().min(1).max(2_147_483_647) }).strict();
/** Own immutable upload intent. Ownership is derived from the verified session, not this input. */
export type AbsenceEvidenceIntent = z.infer<typeof identity>;
const internal = z.object({ outcome: z.enum(["OK", "CONFLICT"]), id: z.string().uuid().optional(), key: z.string().optional(),
  mimeType: z.enum(["image/png", "image/jpeg"]).optional(), byteSize: z.number().int().optional(), checksum: z.string().optional(),
  state: z.enum(["PENDING", "READY", "FAILED"]).optional(), cleanupPending: z.boolean().optional(), usable: z.boolean().optional(), canFinishCleanup: z.boolean().optional() }).strict();
type Internal = z.infer<typeof internal>;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
function parsed(value: unknown): Internal { const row = internal.safeParse(value); if (!row.success) throw new ApiError("INTERNAL_ERROR");
  if (row.data.outcome !== "OK") throw new ApiError("ATTENDANCE_CONFLICT"); return row.data; }
function publicState(row: Internal) {
  if (!row.id || !row.state) throw new ApiError("INTERNAL_ERROR");
  return { evidenceId: row.id, state: row.cleanupPending ? "CleanupPending" as const : row.state === "READY" && row.usable ? "Ready" as const : row.state === "PENDING" ? "Pending" as const : "Unavailable" as const };
}

/**
 * Compose short own-session staging transactions with complete decoding and private Storage outside DB locks.
 * @param options Existing backend-only Storage adapter and optional disposable test client.
 * @returns Authorize/upload/status/remove/content operations; no metadata or provider diagnostic is serialized.
 * @throws Reviewed auth/conflict/upload/internal errors. No explanation, medical decision, refund or credit mutation.
 */
export function createAbsenceEvidenceService(options: { storage: RegistrationStorage; client?: PrismaClient }) {
  async function stage(token: string, input: AbsenceEvidenceIntent, mode: string, hash: string | null = null, metadata: unknown = null) {
    const intent = identity.parse(input);
    return withSession(digest(token), async (tx, user) => {
      if (user.role !== "STUDENT") throw new ApiError("FORBIDDEN");
      const rows = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_absence_evidence_stage(${mode}::text,
        ${intent.attendanceId}::uuid,${intent.operationId}::uuid,${intent.expectedAttendanceVersion}::integer,${hash}::text,
        ${metadata === null ? null : JSON.stringify(metadata)}::jsonb) AS result`;
      const row = parsed(rows[0]?.result);
      if (mode === "ready") await appendAudit(tx, { userId: user.id, action: "ABSENCE_EVIDENCE_READY", targetEntity: "AbsenceEvidence", targetId: row.id!, payload: {} });
      return row;
    }, options.client, mode === "ready" ? "interactive" : "background");
  }
  async function remove(token: string, input: AbsenceEvidenceIntent) {
    const row = await stage(token, input, "cleanup");
    if (!row.key) throw new ApiError("INTERNAL_ERROR");
    try { await options.storage.remove(row.key); }
    catch { throw new ApiError("INTERNAL_ERROR"); }
    const cleaned = await stage(token, input, "cleaned");
    return { ...publicState(cleaned), retryAfterSeconds: cleaned.cleanupPending ? 120 : 0 };
  }
  async function view(token: string, evidenceId: string, audience: "STUDENT" | "ADMIN", audit: boolean) {
    z.string().uuid().parse(evidenceId);
    return withSession(digest(token), async (tx, user) => {
      if (user.role !== audience) throw new ApiError("FORBIDDEN");
      const rows = await tx.$queryRaw<Array<{ result: unknown }>>`SELECT public.oak_absence_evidence_view(${evidenceId}::uuid,${audience}::text) AS result`;
      const row = parsed(rows[0]?.result);
      if (audit) await appendAudit(tx, { userId: user.id, action: "ABSENCE_EVIDENCE_VIEWED", targetEntity: "AbsenceEvidence", targetId: evidenceId, payload: {} });
      return row;
    }, options.client);
  }
  return {
    /** Verify own current absence/version before HTTP buffering; no idle renewal or Storage work. */
    authorize: (token: string, input: AbsenceEvidenceIntent) => stage(token, input, "authorize").then(() => undefined),
    /** Read original intent state without leaking episode IDs, checksum or object keys; no automatic upload retry. */
    status: async (token: string, input: AbsenceEvidenceIntent) => publicState(await stage(token, input, "status")),
    /** Retire only unattached evidence and remove its exact key; retry after quiescence closes late-upload cleanup. */
    remove,
    /** Validate, reserve once, privately upload and recheck current episode/version before acknowledging Ready. */
    async upload(token: string, input: AbsenceEvidenceIntent, content: ImageInput) {
      const intent = identity.parse(input); await stage(token, intent, "authorize");
      const image = await validateRegistrationImage(content);
      const metadata = { mimeType: image.mimeType, byteSize: image.byteSize, width: image.width, height: image.height, checksum: image.checksum };
      const hash = digest(JSON.stringify({ ...intent, ...metadata }));
      const prepared = await stage(token, intent, "prepare", hash, metadata);
      if (!prepared.key || !prepared.id) throw new ApiError("INTERNAL_ERROR");
      if (prepared.state === "READY" && prepared.usable) return { evidenceId: prepared.id, state: "Ready" as const };
      try {
        await options.storage.upload(prepared.key, image);
        const ready = await stage(token, intent, "ready", hash, metadata);
        return { evidenceId: ready.id!, state: "Ready" as const };
      } catch (failure) {
        // A lost response may hide a committed Ready+audit transaction. Never compensate that successful intent.
        let cleanupSafe = false;
        try { const saved = await stage(token, intent, "status"); if (saved.state === "READY" && saved.usable) return { evidenceId: saved.id!, state: "Ready" as const }; cleanupSafe = true; }
        catch { /* Leave the durable exact-key intent for explicit owner-scoped recovery. */ }
        if (cleanupSafe) try { await remove(token, intent); } catch { /* Failed cleanup remains durable, never guessed successful. */ }
        if (failure instanceof ApiError) throw failure;
        throw new ApiError("INTERNAL_ERROR");
      }
    },
    /** Authorize and audit before bounded download; re-authorize after I/O and check recorded bytes before returning content. */
    async content(token: string, evidenceId: string, audience: "STUDENT" | "ADMIN") {
      const row = await view(token, evidenceId, audience, true);
      if (!row.key || !options.storage.download) throw new ApiError("INTERNAL_ERROR");
      let image: { bytes: Buffer; mimeType: "image/png" | "image/jpeg" };
      try { image = await options.storage.download(row.key); } catch { throw new ApiError("INTERNAL_ERROR"); }
      const current = await view(token, evidenceId, audience, false);
      if (current.key !== row.key || image.mimeType !== row.mimeType || image.bytes.length !== row.byteSize || digest(image.bytes) !== row.checksum) throw new ApiError("INTERNAL_ERROR");
      return image;
    },
  };
}
