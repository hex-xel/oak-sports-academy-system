import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { AdminTrainingSession, AdminSchedulePage, AdminSchedulingWorkspace } from "@oak/shared";
import { listSchedulingResources, listSchedulingAvailability } from "./configuration.service.js";
import { listSchedulingBands } from "./scheduling.service.js";
import { ApiError, SessionContextError } from "../../middleware/error-handler.js";
import { scheduleRangeSchema } from "./scheduling.schemas.js";

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const filters = z.object({ coachId: uuid.optional(), areaId: uuid.optional(), ageBandId: uuid.optional(),
  state: z.enum(["DRAFT", "PUBLISHED", "CANCELLED"]).optional() }).strict();
const resource = { id: true, displayName: true, active: true, version: true } as const;
const select = { id: true, version: true, state: true, classType: true, module: true, studentType: true, program: true, startsAt: true, endsAt: true,
  capacity: true, cancellationReason: true, displaySnapshot: true, ageBand: { select: { id: true, code: true, minAge: true, maxAge: true, policyVersion: true } },
  coach: { select: resource }, area: { select: resource }, assignments: { where: { state: "ACTIVE" }, orderBy: { studentId: "asc" }, take: 10,
    select: { id: true, studentId: true, entitlementId: true, state: true, version: true, entitlement: { select: { enrollment: {
      select: { application: { select: { profile: { select: { firstName: true, surname: true } } } } } } } } } },
} as const satisfies Prisma.GroupTrainingSessionSelect;
type Row = Prisma.GroupTrainingSessionGetPayload<{ select: typeof select }>;
async function actor(tx: Prisma.TransactionClient): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ id: string; role: string }>>`SELECT u.id,u.role FROM public.users u WHERE u.id=public.oak_current_user_id()`;
  if (!rows[0]) throw new SessionContextError();
  if (rows[0].role !== "ADMIN") throw new ApiError("FORBIDDEN"); return rows[0].id;
}
function project(row: Row): AdminTrainingSession {
  const display = z.object({ coachName: z.string().min(1).max(120), areaName: z.string().min(1).max(120) }).strict().parse(row.displaySnapshot);
  return { id: row.id, module: z.union([z.literal(1),z.literal(2)]).nullable().parse(row.module), version: row.version, status: row.state === "DRAFT" ? "Draft" : row.state === "PUBLISHED" ? "Published" : "Cancelled",
    trainingKind: row.classType === "ELITE" ? "experienced-elite" : row.module === 2 ? "module-2-group" : row.studentType === "NEW_WHITE_BELT" ? "module-1-group" : "experienced-group",
    program: row.program === null ? null : z.enum(["kyorugi", "poomsae", "mixed"]).parse(row.program), startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(), timezone: "Asia/Manila", capacity: row.capacity, ageBand: row.ageBand, coach: row.coach, area: row.area,
    coachName: row.state === "DRAFT" ? row.coach.displayName : display.coachName,
    areaName: row.state === "DRAFT" ? row.area.displayName : display.areaName,
    cancellationReason: row.cancellationReason, roster: row.assignments.map(item => {
      const profile = item.entitlement.enrollment.application.profile;
      return { id: item.id, studentId: item.studentId, studentName: profile ? `${profile.firstName} ${profile.surname}` : "Name unavailable",
        entitlementId: item.entitlementId, state: "Active", version: item.version, issues: [] };
    }) };
}
/**
 * Consolidate initial/range/post-save workspace panels into one bounded authorized HTTP read.
 * @param tx Verified restricted Admin transaction. @param input Same strict range/filters as list, max20sessions.
 * @returns Sessions,50coaches/areas/windows, fixed policies and private planning availability; bounded cursors.
 * @throws Safe auth/validation/conflict or SQL errors. No mutation/initialization; availability never authorizes writes.
 */
export async function getAdminSchedulingWorkspace(tx: Prisma.TransactionClient, input: unknown): Promise<AdminSchedulingWorkspace> {
  await actor(tx);
  const raw = z.object({ from: z.string(), to: z.string(), limit: z.coerce.number().int().min(1).max(20).default(20),
    coachId: uuid.optional(), areaId: uuid.optional(), ageBandId: uuid.optional(), state: z.enum(["DRAFT", "PUBLISHED", "CANCELLED"]).optional() }).strict().parse(input);
  const sessions = await listAdminTrainingSessions(tx, raw);
  const [coaches, areas, bands, windows] = await Promise.all([listSchedulingResources(tx, "coach", { limit: 50 }),
    listSchedulingResources(tx, "area", { limit: 50 }), listSchedulingBands(tx), listSchedulingAvailability(tx, { from: raw.from, to: raw.to, limit: 50 })]);
  const rollout = await tx.$queryRaw<Array<{ available: boolean }>>`SELECT
    to_regprocedure('public.oak_schedule_elite_draft(uuid,uuid,integer,jsonb)') IS NOT NULL
    AND to_regprocedure('public.oak_schedule_elite_publish(uuid,uuid,integer,boolean)') IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.group_training_sessions'::regclass
      AND conname='elite_schedule_rollout_closed') AS available`;
  if (rollout.length !== 1 || typeof rollout[0]?.available !== "boolean") throw new ApiError("INTERNAL_ERROR");
  return { sessions, coaches, areas, bands, windows, eliteSchedulingAvailable: rollout[0].available };
}
/**
 * Read a bounded, filtered chronological Admin daily/week page without eligibility evidence or contacts.
 * @param tx Verified restricted Admin transaction. @param input Strict range/cursor/filters, max42days/50rows.
 * @returns Curated session/resource/active-roster projections and stable continuation cursor.
 * @throws Safe auth/validation/conflict or SQL errors. Read-only; no session renewal or initialization.
 */
export async function listAdminTrainingSessions(tx: Prisma.TransactionClient, input: unknown): Promise<AdminSchedulePage> {
  await actor(tx);
  const raw = z.object({ from: z.unknown(), to: z.unknown(), cursor: z.unknown().optional(), limit: z.unknown().optional(),
    coachId: z.unknown().optional(), areaId: z.unknown().optional(), ageBandId: z.unknown().optional(), state: z.unknown().optional() }).strict().parse(input);
  const { coachId, areaId, ageBandId, state, ...range } = raw; const bound = scheduleRangeSchema.parse(range);
  const filter = filters.parse({ ...(coachId === undefined ? {} : { coachId }), ...(areaId === undefined ? {} : { areaId }),
    ...(ageBandId === undefined ? {} : { ageBandId }), ...(state === undefined ? {} : { state }) });
  const cursor = bound.cursor ? await tx.groupTrainingSession.findUnique({ where: { id: bound.cursor }, select: { startsAt: true } }) : null;
  if (bound.cursor && !cursor) throw new ApiError("SCHEDULE_CONFLICT");
  const from = new Date(`${bound.from}T00:00:00+08:00`); const to = new Date(new Date(`${bound.to}T00:00:00+08:00`).getTime() + 86_400_000);
  const rows = await tx.groupTrainingSession.findMany({ where: { ...(filter.coachId ? { coachId: filter.coachId } : {}),
    ...(filter.areaId ? { areaId: filter.areaId } : {}), ...(filter.ageBandId ? { ageBandId: filter.ageBandId } : {}),
    ...(filter.state ? { state: filter.state } : {}), startsAt: { gte: from, lt: to },
    ...(cursor && bound.cursor ? { OR: [{ startsAt: { gt: cursor.startsAt } }, { startsAt: cursor.startsAt, id: { gt: bound.cursor } }] } : {}) },
    orderBy: [{ startsAt: "asc" }, { id: "asc" }], take: bound.limit + 1, select });
  const items = rows.slice(0, bound.limit).map(project);
  return { retrievedAt: new Date().toISOString(), items, nextCursor: rows.length > bound.limit ? items.at(-1)?.id ?? null : null };
}
/**
 * Read one actual Admin class and at most10active roster entries; never returns private eligibility snapshots.
 * @param tx Verified restricted Admin transaction. @param id Actual session UUID.
 * @returns Current version and curated class/roster. @throws Safe auth/validation/forbidden or SQL failure.
 * @remarks Read-only; revision/cancel mutations remain later tasks.
 */
export async function getAdminTrainingSession(tx: Prisma.TransactionClient, id: string): Promise<AdminTrainingSession> {
  await actor(tx); const row = await tx.groupTrainingSession.findUnique({ where: { id: uuid.parse(id) }, select });
  if (!row) throw new ApiError("FORBIDDEN"); return project(row);
}
/**
 * Reconcile only the current actor's immutable reviewed operation result, without exposing stored request hashes.
 * @param tx Verified restricted Admin transaction. @param id Original operation UUID.
 * @returns found=false when absent, otherwise curated receipt; absence does not authorize a new operation.
 * @throws Safe auth/validation/forbidden/internal or SQL errors. Read-only, no automatic retry.
 */
export async function getSchedulingOperation(tx: Prisma.TransactionClient, id: string): Promise<{ found: boolean; receipt?: unknown }> {
  const userId = await actor(tx); const row = await tx.schedulingOperation.findUnique({ where: { operationId: uuid.parse(id) } });
  if (!row) return { found: false }; if (row.actorId !== userId) throw new ApiError("FORBIDDEN");
  const profile = z.object({ id: uuid, displayName: z.string().min(1).max(120), active: z.boolean(), version: z.number().int().positive() }).strict();
  const window = z.object({ id: uuid, coachId: uuid.nullable(), areaId: uuid.nullable(), startsAt: z.string().datetime(), endsAt: z.string().datetime(), version: z.number().int().positive() }).strict();
  const base = { operationId: uuid, targetId: uuid, resource: z.literal("session"), version: z.number().int().positive(), revisionId: uuid,
    assignmentIds: z.array(uuid).max(10), warnings: z.array(z.object({ studentId: uuid, code: z.literal("WEEKLY_SHORTFALL") }).strict()).max(10) };
  const record = z.union([
    z.object({ ...base, status: z.literal("Draft") }).strict(),
    z.object({ ...base, status: z.literal("Published"), eventIds: z.array(uuid).max(10) }).strict(),
    z.object({ ...base, status: z.enum(["Published", "Cancelled"]), releasedAssignmentIds: z.array(uuid).max(10), eventIds: z.array(uuid).max(20) }).strict(),
    z.object({ operationId: uuid, kind: z.enum(["coach", "area"]), record: profile }).strict(),
    z.object({ operationId: uuid, kind: z.literal("availability"), record: window }).strict(),
    z.object({operationId:uuid,kind:z.literal("availability-pair"),record:z.object({coach:window,area:window}).strict()}).strict(),
    z.object({ operationId: uuid, bands: z.array(z.object({ id: uuid, code: z.enum(["AGE_3_5", "AGE_6_10", "AGE_11_15", "AGE_16_PLUS"]),
      minAge: z.number().int(), maxAge: z.number().int().nullable(), policyVersion: z.literal(1) }).strict()).length(4) }).strict(),
  ]).safeParse(row.resultSnapshot);
  if (!record.success || record.data.operationId !== row.operationId) throw new ApiError("INTERNAL_ERROR");
  return { found: true, receipt: record.data };
}
