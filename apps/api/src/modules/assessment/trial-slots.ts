import { Prisma } from "@prisma/client";
import type { RequestHandler } from "express";
import { createHash } from "node:crypto";
import type { AssessmentEmailSender } from "../../lib/email.js";
import { withSession } from "../../lib/prisma.js";
import { sendTrialChangeEmails } from "./trial-change-email.js";
import type { AuthWorkContext } from "../../middleware/require-auth.js";
import { PERMISSIONS } from "@oak/shared";
import { z } from "zod";
import { ApiError } from "../../middleware/error-handler.js";
import { requireAuth } from "../../middleware/require-auth.js";
import { readAdminToken } from "../auth/admin-auth.controller.js";
import { appendAudit } from "../audit/audit.service.js";
import { withRegistration } from "../registration/capability.js";
import { readRegistrationToken, validateRegistrationBoundary } from "../registration/registration.controller.js";

const slotInput = z.object({
  id: z.string().uuid(),
  operationId: z.string().uuid(),
  version: z.number().int().min(0).max(2_147_483_647),
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime(),
  capacity: z.number().int().min(1).max(10),
  active: z.boolean(),
  affectedToken: z.string().regex(/^[0-9a-f]{32}$/).optional(),
  confirmed: z.literal(true).optional(),
}).strict().refine(value => Date.parse(value.endsAt) > Date.parse(value.startsAt), {
  path: ["endsAt"], message: "End time must be after the start.",
});

async function readSlots(tx: Prisma.TransactionClient, admin = false) {
  const slots = await tx.$queryRaw<Array<{
    id: string; startsAt: Date; endsAt: Date; capacity: number; active: boolean; version: number; remaining: number;
  }>>`
    SELECT id, starts_at AS "startsAt", ends_at AS "endsAt", capacity, active, version, remaining
    FROM public.oak_trial_slots_list()
  `;
  const emails = admin ? await tx.$queryRaw<Array<{ slotId: string; sent: number; pending: number }>>`
    SELECT o.slot_id AS "slotId",count(*) FILTER(WHERE e.state='SENT')::integer AS sent,
      count(*) FILTER(WHERE e.state IN ('PENDING','FAILED','SENDING'))::integer AS pending
    FROM public.trial_slot_change_emails e JOIN public.trial_slot_operations o ON o.operation_id=e."operationId"
    JOIN public.trial_slots s ON s.id=o.slot_id WHERE s.starts_at>statement_timestamp() GROUP BY o.slot_id` : [];
  const locks=admin ? await tx.$queryRaw<Array<{id:string;locked:boolean}>>`
    SELECT id,public.oak_trial_slot_is_locked(id) AS locked FROM public.trial_slots WHERE starts_at>statement_timestamp()` : [];
  return { slots: slots.map(slot => ({
    ...slot, startsAt: slot.startsAt.toISOString(), endsAt: slot.endsAt.toISOString(),
    ...(admin ? { locked:locks.find(row=>row.id===slot.id)?.locked!==false,changeEmails: emails.find(row => row.slotId === slot.id) ?? { sent: 0, pending: 0 } } : {}),
    timezone: "Asia/Manila" as const,
  })) };
}

/**
 * List future slots visible to the authenticated Admin under RLS.
 * @returns A bounded chronological slot list with Manila timezone metadata.
 * @throws Safe authorization or database errors through the API handler.
 */
export const listAdminTrialSlots = requireAuth(PERMISSIONS.STUDENTS_MANAGE, async ({ req, tx, user }) => {
  z.object({}).strict().parse(req.query);
  if (user.role !== "ADMIN") throw new ApiError("FORBIDDEN");
  return readSlots(tx, true);
}, { readToken: readAdminToken, activity: "background" });

/**
 * Create or version-edit a dated slot with an immutable operation receipt.
 * @returns Slot ID and recorded version after transaction commit.
 * @throws Validation, permission or stale-operation errors. Writes an audit record.
 */
async function saveSlot({ req, tx, user }: AuthWorkContext) {
  if (user.role !== "ADMIN") throw new ApiError("FORBIDDEN");
  const input = slotInput.parse(req.body);
  let result: { outcome: string; new_version: number | null; delivery_ids?: string[] } | undefined;
  try { [result] = input.version > 0 ? await tx.$queryRaw<Array<{ outcome: string; new_version: number | null; delivery_ids: string[] }>>`
    SELECT * FROM public.oak_trial_slot_change(${input.id}::uuid,${input.operationId}::uuid,${input.version}::integer,
      ${input.startsAt}::timestamptz,${input.endsAt}::timestamptz,${input.capacity}::integer,${input.active}::boolean,
      ${input.affectedToken ?? null}::text,${input.confirmed ?? false}::boolean)
  ` : await tx.$queryRaw<Array<{ outcome: string; new_version: number | null }>>`
    SELECT * FROM public.oak_trial_slot_save(
      ${input.id}::uuid, ${input.operationId}::uuid, ${input.version}::integer,
      ${input.startsAt}::timestamptz, ${input.endsAt}::timestamptz,
      ${input.capacity}::integer, ${input.active}::boolean)
  `; } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.meta?.["code"] === "23P01") throw new ApiError("SCHEDULE_ASSESSMENT_CONFLICT");
    throw error;
  }
  if (result?.outcome === "FORBIDDEN") throw new ApiError("FORBIDDEN");
  if (result?.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
  if (result?.outcome === "CAPACITY") throw new ApiError("VALIDATION_ERROR");
  if (result?.outcome === "CONFLICT"||result?.outcome === "LOCKED") throw new ApiError("REGISTRATION_CONFLICT");
  if (!result || !["OK", "REPLAY"].includes(result.outcome) || result.new_version === null) throw new ApiError("INTERNAL_ERROR");
  if (result.outcome === "OK") await appendAudit(tx, {
    userId: user.id, action: "TRIAL_SLOT_SAVED", targetEntity: "TrialSlot", targetId: input.id,
    payload: { operationId: input.operationId, version: result.new_version },
  });
  return { id: input.id, version: result.new_version, deliveryIds: result.delivery_ids ?? [] };
}

/** Save and then dispatch committed schedule-change emails using fresh authorized transactions. */
export function createSaveAdminTrialSlot(getSender: () => Promise<AssessmentEmailSender | undefined>): RequestHandler {
  return (req, res, next) => requireAuth(PERMISSIONS.STUDENTS_MANAGE, saveSlot, {
    readToken: readAdminToken, activity: "interactive", afterCommit: async result => {
      try {
        const sender = result.deliveryIds.length ? await getSender() : undefined;
        if (sender) {
          const hash = createHash("sha256").update(readAdminToken(req), "utf8").digest("hex");
          await sendTrialChangeEmails(work => withSession(hash, tx => work(tx)), result.deliveryIds, sender);
        }
      } catch { /* Committed operations retain durable pending emails for explicit retry. */ }
      return result;
    },
  })(req, res, next);
}

/** Preview affected current applications and a stale-review token for an existing slot. */
export const previewTrialSlotChange = requireAuth(PERMISSIONS.STUDENTS_MANAGE, async ({ req, tx }) => {
  const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
  const [row] = await tx.$queryRaw<Array<{ preview: unknown }>>`SELECT public.oak_trial_slot_change_preview(${id}::uuid) AS preview`;
  if (!row?.preview) throw new ApiError("FORBIDDEN");
  return row.preview;
}, { readToken: readAdminToken, activity: "background" });

/** Retry only outstanding change messages for a reviewed Admin slot, without repeating the change. */
export function createRetryTrialChangeEmails(getSender: () => Promise<AssessmentEmailSender | undefined>): RequestHandler {
  return (req, res, next) => requireAuth(PERMISSIONS.STUDENTS_MANAGE, async ({ tx, user }) => {
    if (user.role !== "ADMIN") throw new ApiError("FORBIDDEN");
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    z.object({}).strict().parse(req.body);
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT e.id FROM public.trial_slot_change_emails e JOIN public.trial_slot_operations o ON o.operation_id=e."operationId"
      WHERE o.slot_id=${id}::uuid AND e.state IN ('PENDING','FAILED','SENDING') ORDER BY e.id LIMIT 10`;
    if (rows.length) await appendAudit(tx, { userId: user.id, action: "TRIAL_CHANGE_EMAIL_RETRY", targetEntity: "TrialSlot", targetId: id, payload: { count: rows.length } });
    return { deliveryIds: rows.map(row => row.id) };
  }, { readToken: readAdminToken, activity: "interactive", afterCommit: async result => {
    const sender = result.deliveryIds.length ? await getSender() : undefined;
    if (result.deliveryIds.length && !sender) throw new ApiError("DELIVERY_UNAVAILABLE");
    if (sender) {
      const hash = createHash("sha256").update(readAdminToken(req), "utf8").digest("hex");
      await sendTrialChangeEmails(work => withSession(hash, tx => work(tx)), result.deliveryIds, sender);
    }
    return result;
  } })(req, res, next);
}

/**
 * List active future trial slots for a verified registration capability.
 * @returns JSON slot list after the capability transaction commits.
 * @throws Safe proof, validation or database errors through Express next.
 */
export const listApplicantTrialSlots: RequestHandler = (req, res, next) => {
  void (async () => {
    validateRegistrationBoundary(req);
    const result = await withRegistration(readRegistrationToken(req), true, tx => readSlots(tx));
    res.status(200).json(result);
  })().catch(next);
};

/** Preview assessment/class overlap without exposing applicants or Student rosters. */
export const assessmentIntervalConflicts = requireAuth(PERMISSIONS.STUDENTS_MANAGE, async ({ req, tx, user }) => {
  if (user.role !== "ADMIN") throw new ApiError("FORBIDDEN");
  const query = z.object({ startsAt: z.string().datetime(), endsAt: z.string().datetime() }).strict().parse(req.query);
  if (Date.parse(query.endsAt) <= Date.parse(query.startsAt)) throw new ApiError("VALIDATION_ERROR");
  const [result] = await tx.$queryRaw<Array<{ assessment: boolean; training: boolean }>>`
    SELECT * FROM public.oak_assessment_interval_conflicts(${new Date(query.startsAt)}::timestamptz,${new Date(query.endsAt)}::timestamptz)`;
  if (!result) throw new ApiError("INTERNAL_ERROR");
  return result;
}, { readToken: readAdminToken, activity: "background" });
