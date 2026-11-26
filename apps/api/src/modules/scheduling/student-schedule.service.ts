import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { OwnScheduledSession, StudentSchedulePage, ScheduleChangePage } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { scheduleRangeSchema, scheduleChangesQuerySchema } from "./scheduling.schemas.js";

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const instant = z.string().datetime({ precision: 3 }).refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const ownSchema = z.object({ id: uuid, assignmentId: uuid, revisionId: uuid, version: z.number().int().positive(),
  trainingKind: z.enum(["module-1-group", "module-2-group", "experienced-group", "experienced-elite"]), program: z.enum(["kyorugi", "poomsae", "mixed"]).nullable(),
  coachName: z.string().trim().min(1).max(120), areaName: z.string().trim().min(1).max(120), startsAt: instant, endsAt: instant,
  timezone: z.literal("Asia/Manila"), status: z.enum(["Published", "Cancelled"]), cancellationReason: z.string().trim().min(1).max(300).nullable(),
}).refine(row => row.endsAt > row.startsAt && ((row.trainingKind === "module-1-group" || row.trainingKind === "module-2-group") ? row.program === null : row.program !== null) &&
  (row.status === "Published" ? row.cancellationReason === null : row.cancellationReason !== null));
const select = { id: true, sessionId: true, events: { orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1, select: { revisionId: true } },
  session: { select: { id: true, version: true, state: true, classType: true, module: true, studentType: true, program: true, startsAt: true, endsAt: true,
    displaySnapshot: true, cancellationReason: true } } } satisfies Prisma.SessionAssignmentSelect;
type Assignment = Prisma.SessionAssignmentGetPayload<{ select: typeof select }>;
async function student(tx: Prisma.TransactionClient): Promise<string> {
  const users = await tx.$queryRaw<Array<{ id: string; role: string }>>`SELECT id,role FROM public.users WHERE id=public.oak_current_user_id()`;
  if (users[0]?.role !== "STUDENT") throw new ApiError("FORBIDDEN"); return users[0].id;
}
async function clock(tx: Prisma.TransactionClient): Promise<Date> {
  const rows = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
  if (!rows[0]) throw new ApiError("INTERNAL_ERROR"); return rows[0].now;
}
function project(row: Assignment): OwnScheduledSession {
  const value = row.session; const names = z.object({ coachName: z.string(), areaName: z.string() }).safeParse(value.displaySnapshot);
  const parsed = ownSchema.safeParse({ id: value.id, assignmentId: row.id, revisionId: row.events[0]?.revisionId, version: value.version,
    trainingKind: value.classType === "ELITE" ? "experienced-elite" : value.module === 2 ? "module-2-group" : value.studentType === "NEW_WHITE_BELT" ? "module-1-group" : "experienced-group", program: value.program,
    ...(names.success ? names.data : {}), startsAt: value.startsAt.toISOString(), endsAt: value.endsAt.toISOString(), timezone: "Asia/Manila",
    status: value.state === "PUBLISHED" ? "Published" : "Cancelled", cancellationReason: value.cancellationReason });
  if (!parsed.success || value.state === "DRAFT") throw new ApiError("INTERNAL_ERROR"); return parsed.data;
}

/**
 * Read an own42-day/max50-row Manila calendar page under Student RLS.
 * @param tx Verified Student transaction. @param input Strict dates/own cursor/limit/activity, never userId.
 * @returns Curated own current assignments/cancelled history; no roster/private evidence or directory.
 * @throws Safe validation/foreign cursor/auth/integrity errors. SELECT-only; no reservation or idle renewal here.
 */
export async function listOwnSchedule(tx: Prisma.TransactionClient, input: unknown): Promise<StudentSchedulePage> {
  const userId = await student(tx); const query = scheduleRangeSchema.parse(input); const now = await clock(tx);
  const from = new Date(`${query.from}T00:00:00+08:00`); const to = new Date(Date.parse(`${query.to}T00:00:00+08:00`) + 86_400_000);
  const where: Prisma.SessionAssignmentWhereInput = { studentId: userId, publishedAt: { not: null },
    session: { state: { in: ["PUBLISHED", "CANCELLED"] }, startsAt: { gte: from, lt: to } },
    OR: [{ state: "ACTIVE" }, { session: { state: "CANCELLED" } }] };
  const cursor = query.cursor ? await tx.sessionAssignment.findFirst({ where: { ...where, id: query.cursor }, select: { sessionId: true, session: { select: { startsAt: true } } } }) : null;
  if (query.cursor && !cursor) throw new ApiError("SCHEDULE_CONFLICT");
  const conditions: Prisma.SessionAssignmentWhereInput[] = [where];
  if (cursor) conditions.push({ OR: [
    { session: { startsAt: { gt: cursor.session.startsAt } } }, { session: { startsAt: cursor.session.startsAt }, sessionId: { gt: cursor.sessionId } },
  ] });
  const rows = await tx.sessionAssignment.findMany({ where: { AND: conditions }, orderBy: [{ session: { startsAt: "asc" } }, { sessionId: "asc" }], take: query.limit + 1, select });
  const items = rows.slice(0, query.limit).map(project);
  const enrolled = items.length ? true : !!await tx.studentEnrollment.findFirst({ where: { userId, payment: { status: "CONFIRMED" } }, select: { id: true } });
  return { studentId: userId, retrievedAt: now.toISOString(), timezone: "Asia/Manila", availability: items.length ? "scheduled" : enrolled ? "no-assignments" : "not-enrolled",
    items, nextCursor: rows.length > query.limit ? items.at(-1)?.assignmentId ?? null : null };
}

/**
 * Read a bounded immutable own event feed using an independent descending cursor.
 * @param tx Verified Student transaction. @param input Strict own cursor/limit/activity.
 * @returns Allowlisted own snapshots, discarding extra/private JSON fields.
 * @throws Safe auth/validation/foreign cursor/integrity failures; never sends external notifications or mutates data.
 */
export async function listOwnScheduleChanges(tx: Prisma.TransactionClient, input: unknown): Promise<ScheduleChangePage> {
  const userId = await student(tx); const query = scheduleChangesQuerySchema.parse(input); const now = await clock(tx);
  const cursor = query.cursor ? await tx.scheduleRecipientEvent.findFirst({ where: { id: query.cursor, recipientId: userId }, select: { createdAt: true } }) : null;
  if (query.cursor && !cursor) throw new ApiError("SCHEDULE_CONFLICT");
  const rows = await tx.scheduleRecipientEvent.findMany({ where: { recipientId: userId, ...(cursor ? { OR: [
    { createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: query.cursor! } },
  ] } : {}) }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: query.limit + 1,
    select: { id: true, sessionId: true, assignmentId: true, revisionId: true, kind: true, beforeSnapshot: true, afterSnapshot: true, createdAt: true } });
  const items = rows.slice(0, query.limit).map(row => {
    const after = ownSchema.safeParse(row.afterSnapshot); const before = row.beforeSnapshot === null ? null : ownSchema.safeParse(row.beforeSnapshot);
    if (!after.success || (before && !before.success) || after.data.id !== row.sessionId || after.data.assignmentId !== row.assignmentId ||
      after.data.revisionId !== row.revisionId || (before?.success && (before.data.id !== row.sessionId || before.data.assignmentId !== row.assignmentId))) throw new ApiError("INTERNAL_ERROR");
    return { id: row.id, sessionId: row.sessionId, assignmentId: row.assignmentId, revisionId: row.revisionId,
      kind: row.kind === "ASSIGNED" ? "Assigned" as const : row.kind === "CHANGED" ? "Changed" as const : "Cancelled" as const,
      before: before?.success ? before.data : null, after: after.data, createdAt: row.createdAt.toISOString() };
  });
  return { studentId: userId, retrievedAt: now.toISOString(), items, nextCursor: rows.length > query.limit ? items.at(-1)?.id ?? null : null };
}

/**
 * Find the earliest own active Published assignment for the existing Home projection.
 * @param tx Verified Student transaction with session context and ownership RLS.
 * @param now Trusted database instant from the caller, never a client clock.
 * @returns Curated own session or null; excludes ongoing, Draft, released and cancelled classes.
 * @throws Safe forbidden/integrity errors or caller-handled database failures.
 * @remarks SELECT-only: no reservation, attendance, payment, session renewal or provider effect.
 */
export async function getNextOwnSession(tx: Prisma.TransactionClient, now: Date): Promise<OwnScheduledSession | null> {
  const userId = await student(tx);
  const row = await tx.sessionAssignment.findFirst({ where: { studentId: userId, state: "ACTIVE", publishedAt: { not: null },
    session: { state: "PUBLISHED", startsAt: { gte: now } } }, orderBy: [{ session: { startsAt: "asc" } }, { sessionId: "asc" }], select });
  return row ? project(row) : null;
}
