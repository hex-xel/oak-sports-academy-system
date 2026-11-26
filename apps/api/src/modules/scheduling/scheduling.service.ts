import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { SchedulingDraftReceipt, SchedulingPublicationReceipt, SchedulingChangeReceipt, SchedulingCandidatePage, SchedulingBand } from "@oak/shared";
import { ApiError, SessionContextError } from "../../middleware/error-handler.js";
import { trainingSessionCreateSchema, trainingDraftUpdateSchema, trainingSessionPublishSchema, trainingSessionReviseSchema, trainingSessionCancelSchema, schedulingEligibleQuerySchema } from "./scheduling.schemas.js";

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const draftReceipt = z.object({ operationId: uuid, targetId: uuid, resource: z.literal("session"),
  version: z.number().int().positive(), status: z.literal("Draft"), revisionId: uuid, assignmentIds: z.array(uuid).max(10),
  warnings: z.array(z.object({ studentId: uuid, code: z.literal("WEEKLY_SHORTFALL") }).strict()).max(10) }).strict();
const candidatePage = z.object({ nextCursor: uuid.nullable(), items: z.array(z.object({ studentId: uuid,
  studentName: z.string().min(1).max(201).nullable(), eligible: z.boolean(), reason: z.enum([
    "AGE_BAND", "PAID_VALIDITY", "TRAINING_TYPE", "PREFERENCE", "WEEKLY_LIMIT", "RESERVATION_BUDGET", "OVERLAP",
  ]).nullable() }).strict().refine(row => row.eligible === (row.reason === null))).max(50) }).strict();
const publicationReceipt = draftReceipt.extend({ status: z.literal("Published"), assignmentIds: z.array(uuid).min(1).max(10),
  eventIds: z.array(uuid).min(1).max(10) });
const changeReceipt = draftReceipt.extend({ status: z.enum(["Published", "Cancelled"]),
  releasedAssignmentIds: z.array(uuid).max(10), eventIds: z.array(uuid).max(20) });
const validPublishedRoster = (count: number, elite: boolean) => elite ? count === 1 : count >= 3;

function parseChange(rows: Array<{ outcome: string; receipt: unknown }>, elite = false): SchedulingChangeReceipt {
  const row = rows[0]; if (rows.length !== 1 || !row) throw new ApiError("INTERNAL_ERROR");
  if (row.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
  if (row.outcome === "FORBIDDEN") throw new ApiError("FORBIDDEN");
  if (row.outcome === "INELIGIBLE") throw new ApiError("SCHEDULE_INELIGIBLE");
  if (row.outcome === "CAPACITY") throw new ApiError("SCHEDULE_CAPACITY_FULL");
  if (row.outcome === "CONFLICT") throw new ApiError("SCHEDULE_CONFLICT");
  if (row.outcome !== "OK") throw new ApiError("INTERNAL_ERROR");
  const parsed = changeReceipt.safeParse(row.receipt);
  if (!parsed.success || (parsed.data.status === "Published" ? !validPublishedRoster(parsed.data.assignmentIds.length,elite) : parsed.data.assignmentIds.length !== 0) ||
    new Set([...parsed.data.assignmentIds, ...parsed.data.releasedAssignmentIds]).size !== parsed.data.assignmentIds.length + parsed.data.releasedAssignmentIds.length ||
    new Set(parsed.data.eventIds).size !== parsed.data.eventIds.length) throw new ApiError("INTERNAL_ERROR");
  return parsed.data;
}

/**
 * Replace a future Published class's full details/roster atomically with a reason and confirmation.
 * @param tx Verified restricted Admin transaction; caller must commit before reporting success.
 * @param id Target session UUID. @param input Complete final state, operation/version/reason/confirmed.
 * @returns Original immutable receipt on identical replay; released seats and affected-recipient events are distinct.
 * @throws Safe validation/auth/eligibility/capacity/conflict or database failures; failed work rolls back.
 * @remarks Revalidates current paid/resource/age/overlap rules; no attendance, provider or payment mutation.
 */
export async function reviseTrainingSession(tx: Prisma.TransactionClient, id: string, input: unknown): Promise<SchedulingChangeReceipt> {
  await admin(tx); const target = uuid.parse(id);
  const { operationId, expectedVersion, reason, confirmed, ...payload } = trainingSessionReviseSchema.parse(input);
  try { return parseChange(await tx.$queryRaw<Array<{ outcome: string; receipt: unknown }>>`SELECT * FROM public.oak_schedule_revise(
    ${operationId}::uuid,${target}::uuid,${expectedVersion}::integer,${JSON.stringify(payload)}::jsonb,${reason}::text,${confirmed}::boolean)`,payload.classType === "ELITE");
  } catch (error) { return safeDatabaseError(error); }
}

/**
 * Cancel a future Draft/Published class terminally with preserved history and released reservations.
 * @param tx Verified restricted Admin transaction. @param id Target UUID. @param input Stable operation/version/confirmation/reason.
 * @returns Original cancellation receipt on identical replay; only Published active recipients receive events.
 * @throws Safe auth/validation/conflict or database failures. Caller commits before acknowledging success.
 * @remarks No refund, attendance deduction, external delivery or entitlement write; cancelled records cannot revive.
 */
export async function cancelTrainingSession(tx: Prisma.TransactionClient, id: string, input: unknown): Promise<SchedulingChangeReceipt> {
  await admin(tx); const target = uuid.parse(id); const value = trainingSessionCancelSchema.parse(input);
  try { return parseChange(await tx.$queryRaw<Array<{ outcome: string; receipt: unknown }>>`SELECT * FROM public.oak_schedule_cancel(
    ${target}::uuid,${value.operationId}::uuid,${value.expectedVersion}::integer,${value.reason}::text,${value.confirmed}::boolean)`);
  } catch (error) { return safeDatabaseError(error); }
}

async function admin(tx: Prisma.TransactionClient): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ role: string }>>`SELECT u.role FROM public.users u WHERE u.id=public.oak_current_user_id()`;
  if (!rows[0]) throw new SessionContextError();
  if (rows[0].role !== "ADMIN") throw new ApiError("FORBIDDEN");
}
function safeDatabaseError(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010") {
    if (error.meta?.["code"] === "28000") throw new SessionContextError();
    if (error.meta?.["code"] === "42501") throw new ApiError("FORBIDDEN");
    if (error.meta?.["code"] === "22023") throw new ApiError("VALIDATION_ERROR");
    if (error.meta?.["code"] === "23P01") throw new ApiError("SCHEDULE_ASSESSMENT_CONFLICT");
    if (["40001", "40P01", "55P03"].includes(String(error.meta?.["code"]))) throw new ApiError("SCHEDULE_CONFLICT");
  }
  throw error;
}
async function save(tx: Prisma.TransactionClient, operationId: string, target: string | null, version: number | null, payload: object): Promise<SchedulingDraftReceipt> {
  try {
    const rows = await tx.$queryRaw<Array<{ outcome: string; receipt: unknown }>>`SELECT * FROM public.oak_schedule_draft(
      ${operationId}::uuid,${target}::uuid,${version}::integer,${JSON.stringify(payload)}::jsonb)`;
    const row = rows[0];
    if (rows.length !== 1 || !row) throw new ApiError("INTERNAL_ERROR");
    if (row.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
    if (row.outcome === "FORBIDDEN") throw new ApiError("FORBIDDEN");
    if (row.outcome === "CAPACITY") throw new ApiError("SCHEDULE_CAPACITY_FULL");
    if (row.outcome === "INELIGIBLE") throw new ApiError("SCHEDULE_INELIGIBLE");
    if (row.outcome === "CONFLICT") throw new ApiError("SCHEDULE_CONFLICT");
    if (row.outcome !== "OK") throw new ApiError("INTERNAL_ERROR");
    const parsed = draftReceipt.safeParse(row.receipt);
    if (!parsed.success || new Set(parsed.data.assignmentIds).size !== parsed.data.assignmentIds.length) throw new ApiError("INTERNAL_ERROR");
    return parsed.data;
  } catch (error) { return safeDatabaseError(error); }
}

/**
 * Create a future Draft with the complete eligible roster, reservations, revision and audit atomically.
 * @param tx Verified restricted Admin transaction; caller commits before returning success.
 * @param input Strict operation, UTC start, configured resources/band/type and final roster, max10.
 * @returns Original immutable Draft receipt on identical actor-bound replay, with weekly shortfall warnings.
 * @throws Safe auth/validation/eligibility/capacity/conflict errors or caller-handled SQL failure.
 * @remarks No publication, Student event, provider call, enrollment change or attendance deduction.
 */
export async function createTrainingDraft(tx: Prisma.TransactionClient, input: unknown): Promise<SchedulingDraftReceipt> {
  await admin(tx); const { operationId, ...payload } = trainingSessionCreateSchema.parse(input);
  return save(tx, operationId, null, null, payload);
}
/**
 * Replace a future Draft's full details/roster under optimistic version and shared scheduling locks.
 * @param tx Verified restricted Admin transaction. @param id Actual Draft UUID.
 * @param input Strict complete final state with operation and expectedVersion; no lifecycle fields.
 * @returns Original operation receipt, including retained/reactivated assignment IDs and warnings.
 * @throws Safe auth/validation/eligibility/capacity/conflict errors; all failed effects roll back.
 * @remarks Removed seats are released, never deleted; unchanged seats do not double-count themselves.
 */
export async function replaceTrainingDraft(tx: Prisma.TransactionClient, id: string, input: unknown): Promise<SchedulingDraftReceipt> {
  await admin(tx); const target = uuid.parse(id);
  const { operationId, expectedVersion, ...payload } = trainingDraftUpdateSchema.parse(input);
  return save(tx, operationId, target, expectedVersion, payload);
}
/**
 * Publish an eligible future Draft explicitly; receipt, revision, own events and audit commit together.
 * @param tx Verified restricted Admin transaction; caller must await its commit before acknowledging success.
 * @param id Actual Draft UUID. @param input Stable operation, expectedVersion and confirmed=true only.
 * @returns Original actor-bound publication receipt on identical replay, without duplicate events or audit.
 * @throws Safe auth/validation/conflict/eligibility/capacity errors or caller-handled SQL failure.
 * @remarks Rechecks every rule after locks; no external email, attendance, balance or enrollment mutation.
 */
export async function publishTrainingSession(tx: Prisma.TransactionClient, id: string, input: unknown): Promise<SchedulingPublicationReceipt> {
  await admin(tx); const target = uuid.parse(id); const value = trainingSessionPublishSchema.parse(input);
  try {
    const session = await tx.groupTrainingSession.findUnique({where:{id:target},select:{classType:true}});
    const elite = session?.classType === "ELITE";
    const rows = await tx.$queryRaw<Array<{ outcome: string; receipt: unknown }>>`SELECT * FROM public.oak_schedule_publish(
      ${target}::uuid,${value.operationId}::uuid,${value.expectedVersion}::integer,${value.confirmed}::boolean)`;
    const row = rows[0];
    if (rows.length !== 1 || !row) throw new ApiError("INTERNAL_ERROR");
    if (row.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
    if (row.outcome === "FORBIDDEN") throw new ApiError("FORBIDDEN");
    if (row.outcome === "INELIGIBLE") throw new ApiError("SCHEDULE_INELIGIBLE");
    if (row.outcome === "CAPACITY") throw new ApiError("SCHEDULE_CAPACITY_FULL");
    if (row.outcome === "CONFLICT") throw new ApiError("SCHEDULE_CONFLICT");
    if (row.outcome !== "OK") throw new ApiError("INTERNAL_ERROR");
    const parsed = publicationReceipt.safeParse(row.receipt);
    if (!parsed.success || !validPublishedRoster(parsed.data.assignmentIds.length,elite) || parsed.data.eventIds.length !== parsed.data.assignmentIds.length ||
      new Set(parsed.data.eventIds).size !== parsed.data.eventIds.length || new Set(parsed.data.assignmentIds).size !== parsed.data.assignmentIds.length) throw new ApiError("INTERNAL_ERROR");
    return parsed.data;
  } catch (error) { return safeDatabaseError(error); }
}
/**
 * Preview bounded paid Student candidates for a saved future Draft/Published class; save-time checks remain authoritative.
 * @param tx Verified restricted Admin transaction. @param input Session ID and bounded name/UUID cursor.
 * @returns Names/IDs, eligibility and one safe reason; never DOB, checkout/grant or classmates' schedules.
 * @throws Safe auth/validation errors or caller-handled SQL failure. Read-only, no idle renewal or reservation.
 */
export async function listSchedulingCandidates(tx: Prisma.TransactionClient, input: unknown): Promise<SchedulingCandidatePage> {
  await admin(tx); const value = schedulingEligibleQuerySchema.parse(input);
  try {
    const rows = value.eligibleOnly === "true" ? await tx.$queryRaw<Array<{ page: unknown }>>`SELECT public.oak_schedule_available(
      ${value.sessionId}::uuid,${value.cursor ?? null}::uuid,${value.limit}::integer,${value.search ?? null}::text) AS page`
      : await tx.$queryRaw<Array<{ page: unknown }>>`SELECT public.oak_schedule_eligible(
      ${value.sessionId}::uuid,${value.cursor ?? null}::uuid,${value.limit}::integer,${value.search ?? null}::text) AS page`;
    const parsed = candidatePage.safeParse(rows[0]?.page);
    if (rows.length !== 1 || !parsed.success || (value.eligibleOnly === "true" && parsed.data.items.some(row => !row.eligible))) throw new ApiError("INTERNAL_ERROR");
    // Account displayName is optional; the registration profile remains authoritative
    // for a missing name. Fetch only this bounded page's names under the Admin scope.
    const missing = parsed.data.items.filter(row => row.studentName === null).map(row => row.studentId);
    const profiles = missing.length ? await tx.studentProfile.findMany({ where: { application: { userId: { in: missing } } },
      select: { firstName: true, surname: true, application: { select: { userId: true } } } }) : [];
    const names = new Map(profiles.map(row => [row.application.userId, `${row.firstName} ${row.surname}`]));
    return { ...parsed.data, items: parsed.data.items.map(row => ({ ...row, studentName: row.studentName ?? names.get(row.studentId) ?? "Name unavailable" })) };
  } catch (error) { return safeDatabaseError(error); }
}
/**
 * Read the fixed age-policy catalog for Admin configuration; does not seed or alter policy.
 * @param tx Verified restricted Admin transaction. @returns At most four current version1 policies.
 * @throws Safe auth errors or database failure. No writes or implicit policy initialization.
 */
export async function listSchedulingBands(tx: Prisma.TransactionClient): Promise<SchedulingBand[]> {
  await admin(tx);
  return tx.schedulingAgeBand.findMany({ where: { policyVersion: 1 }, orderBy: { minAge: "asc" }, take: 4,
    select: { id: true, code: true, minAge: true, maxAge: true, policyVersion: true } });
}
/**
 * Explicitly initialize only the four approved immutable version1 age bands, preserving existing IDs.
 * @param tx Verified restricted Admin transaction. @param operationId Stable UUID for actor-bound replay.
 * @returns Original catalog receipt; caller commits its policy inserts, operation and audit atomically.
 * @throws Safe auth/validation/conflict errors or SQL failure. Never creates coaches, areas or hours.
 */
export async function initializeSchedulingBands(tx: Prisma.TransactionClient, operationId: string): Promise<{ operationId: string; bands: SchedulingBand[] }> {
  await admin(tx); const id = uuid.parse(operationId);
  try {
    const rows = await tx.$queryRaw<Array<{ receipt: unknown }>>`SELECT public.oak_schedule_initialize_bands(${id}::uuid) AS receipt`;
    const parsed = z.object({ operationId: uuid, bands: z.array(z.object({ id: uuid,
      code: z.enum(["AGE_3_5", "AGE_6_10", "AGE_11_15", "AGE_16_PLUS"]), minAge: z.number().int(),
      maxAge: z.number().int().nullable(), policyVersion: z.literal(1) }).strict()).length(4) }).strict().safeParse(rows[0]?.receipt);
    if (rows.length !== 1 || !parsed.success) throw new ApiError("INTERNAL_ERROR");
    return parsed.data;
  } catch (error) { return safeDatabaseError(error); }
}
