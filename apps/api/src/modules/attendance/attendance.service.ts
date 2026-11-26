import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { AttendanceMarkReceipt, AdminAttendancePage, AdminAttendanceDetail } from "@oak/shared";
import { ApiError, SessionContextError } from "../../middleware/error-handler.js";
import { attendanceMarksSchema, attendanceSessionsQuerySchema } from "./attendance.schemas.js";

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const count = z.number().int().min(0).max(10);
const instant = z.string().datetime({ precision: 3 }).refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const packageCount = z.number().int().min(0).max(2_147_483_647);
const balanceSchema = z.object({ totalSessions: z.number().int().min(10).max(2_147_483_647), usedSessions: packageCount, remainingSessions: packageCount, unconsumedReservations: packageCount }).strict()
  .refine(value => value.usedSessions + value.remainingSessions === value.totalSessions && value.usedSessions + value.unconsumedReservations <= value.totalSessions);
const sessionSchema = z.object({ id: uuid, version: z.number().int().positive(), status: z.literal("Published"), startsAt: instant, endsAt: instant,
  timezone: z.literal("Asia/Manila"), trainingKind: z.enum(["module-1-group", "module-2-group", "experienced-group", "experienced-elite"]), program: z.enum(["kyorugi", "poomsae", "mixed"]).nullable(),
  coachName: z.string().min(1).max(120), areaName: z.string().min(1).max(120), canMark: z.boolean(),
  counts: z.object({ total: count, present: count, absent: count, unmarked: count }).strict().refine(value => value.present + value.absent + value.unmarked === value.total),
}).strict().refine(value => value.endsAt > value.startsAt && ((value.trainingKind === "module-1-group" || value.trainingKind === "module-2-group") ? value.program === null : value.program !== null));
const cursorSchema = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), id: uuid, startsAt: instant }).strict();
const pageSchema = z.object({ date: z.string(), timezone: z.literal("Asia/Manila"), retrievedAt: instant,
  items: z.array(sessionSchema).max(50), cursor: cursorSchema.nullable() }).strict();
const detailSchema = z.object({ retrievedAt: instant, session: sessionSchema, roster: z.array(z.object({
  assignmentId: uuid, studentId: uuid, studentName: z.string().min(1).max(201), entitlementId: uuid,
  attendanceId: uuid.nullable(), attendanceVersion: z.number().int().min(0), mark: z.enum(["Unmarked", "Present", "Absent"]),
  balance: balanceSchema, medicalCreditState: z.enum(["Available", "Void", "Redeemed"]).nullable(),
}).strict().refine(value => value.attendanceId === null ? value.attendanceVersion === 0 && value.mark === "Unmarked" : value.attendanceVersion > 0)).max(10) }).strict()
  .refine(value => value.session.canMark && value.roster.length === value.session.counts.total &&
    new Set(value.roster.map(row => row.assignmentId)).size === value.roster.length &&
    value.roster.filter(row => row.mark === "Present").length === value.session.counts.present &&
    value.roster.filter(row => row.mark === "Absent").length === value.session.counts.absent &&
    value.roster.filter(row => row.mark === "Unmarked").length === value.session.counts.unmarked);
const receiptSchema = z.object({ operationId: uuid, sessionId: uuid, sessionVersion: z.number().int().positive(),
  changes: z.array(z.object({ assignmentId: uuid, attendanceId: uuid, revisionId: uuid, entryId: uuid,
    medicalCreditRevisionId: uuid.nullable(), version: z.number().int().positive(), mark: z.enum(["Unmarked", "Present", "Absent"]),
    debitDelta: z.union([z.literal(-1), z.literal(0), z.literal(1)]), medicalCreditState: z.enum(["Available", "Void", "Redeemed"]).nullable(),
    balance: z.object({ totalSessions: z.number().int().min(10).max(2_147_483_647), usedSessions: packageCount, remainingSessions: packageCount, unconsumedReservations: packageCount }).strict()
      .refine(value => value.usedSessions + value.remainingSessions === value.totalSessions && value.usedSessions + value.unconsumedReservations <= value.totalSessions),
  }).strict()).min(1).max(10),
}).strict().refine(value => new Set(value.changes.map(row => row.assignmentId)).size === value.changes.length);

function databaseFailure(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010") {
    const code = error.meta?.["code"];
    if (code === "28000") throw new SessionContextError();
    if (code === "42501") throw new ApiError("FORBIDDEN");
    if (code === "22023") throw new ApiError("VALIDATION_ERROR");
    if (["40001", "40P01", "55P03", "23505", "23514"].includes(String(code))) throw new ApiError("ATTENDANCE_CONFLICT");
  }
  throw error;
}

function readOutcome(rows: Array<{ outcome: string; payload: unknown }>): unknown {
  const row = rows[0];
  if (rows.length !== 1 || !row) throw new ApiError("INTERNAL_ERROR");
  if (row.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
  if (row.outcome === "CONFLICT") throw new ApiError("ATTENDANCE_CONFLICT");
  if (row.outcome === "NOT_STARTED") throw new ApiError("ATTENDANCE_NOT_STARTED");
  if (row.outcome !== "OK") throw new ApiError("INTERNAL_ERROR");
  return row.payload;
}

/**
 * List one bounded Manila day's Published classes, with actual marks and read-only future availability.
 * @param tx Verified Admin transaction; SQL independently checks the current role.
 * @param input Strict date/activity/limit and optional date/start/UUID-scoped cursor.
 * @returns Curated ordered class page and canonical opaque next cursor, without rosters or private medical data.
 * @throws Safe validation, session, permission or stale-cursor errors; no writes or provider calls.
 */
export async function listAdminAttendanceSessions(tx: Prisma.TransactionClient, input: unknown): Promise<AdminAttendancePage> {
  const query = attendanceSessionsQuerySchema.parse(input); let cursor: z.infer<typeof cursorSchema> | null = null;
  if (query.cursor) {
    try {
      const decoded = Buffer.from(query.cursor, "base64url");
      if (decoded.toString("base64url") !== query.cursor) throw new Error();
      cursor = cursorSchema.parse(JSON.parse(decoded.toString("utf8")));
    } catch { throw new ApiError("VALIDATION_ERROR"); }
    if (cursor.date !== query.date) throw new ApiError("ATTENDANCE_CONFLICT");
  }
  try {
    const rows = await tx.$queryRaw<Array<{ outcome: string; payload: unknown }>>`SELECT * FROM public.oak_attendance_sessions(
      ${query.date}::date,${cursor?.id ?? null}::uuid,${cursor?.startsAt ?? null}::timestamptz,${query.limit}::integer)`;
    const result = pageSchema.safeParse(readOutcome(rows));
    if (!result.success) throw new ApiError("INTERNAL_ERROR");
    const parsed = result.data;
    if (parsed.date !== query.date || parsed.items.length > query.limit ||
      new Set(parsed.items.map(row => row.id)).size !== parsed.items.length ||
      parsed.items.some(row => row.canMark !== (row.startsAt <= parsed.retrievedAt))) throw new ApiError("INTERNAL_ERROR");
    const { cursor: next, ...page } = result.data;
    return { ...page, nextCursor: next ? Buffer.from(JSON.stringify(next)).toString("base64url") : null };
  } catch (error) { return databaseFailure(error); }
}

/**
 * Read the selected started Published roster from original paid assignment proof.
 * @param tx Verified Admin transaction; SQL independently checks the current role.
 * @param sessionId Selected class UUID, never a Student or entitlement override.
 * @returns Explicit Unmarked/version-zero rows or saved marks with current authoritative package balances.
 * @throws Safe permission/not-started/conflict errors for unavailable sources; no profile-age revalidation or mutation.
 */
export async function getAdminAttendanceSession(tx: Prisma.TransactionClient, sessionId: string): Promise<AdminAttendanceDetail> {
  const id = uuid.parse(sessionId);
  try {
    const rows = await tx.$queryRaw<Array<{ outcome: string; payload: unknown }>>`SELECT * FROM public.oak_attendance_session(${id}::uuid)`;
    const result = detailSchema.safeParse(readOutcome(rows));
    if (!result.success || result.data.session.id !== id) throw new ApiError("INTERNAL_ERROR");
    return result.data;
  } catch (error) { return databaseFailure(error); }
}

/**
 * Commit an explicit Admin batch using the restricted atomic from-start procedure.
 * @param tx Verified authenticated transaction; caller must commit before acknowledging success.
 * @param sessionId Historical Published source UUID.
 * @param input Strict operation/version/confirmation and at most ten explicit assignment changes.
 * @returns Original curated receipt for identical actor/payload replay; no second debit is written.
 * @throws Safe validation, authorization, not-started or conflict errors; other failures reach the safe global handler.
 * @remarks Writes journal/cache/history/medical invalidation/audit atomically, without provider calls or automatic retry.
 */
export async function markAttendance(tx: Prisma.TransactionClient, sessionId: string, input: unknown): Promise<AttendanceMarkReceipt> {
  const target = uuid.parse(sessionId); const value = attendanceMarksSchema.parse(input);
  try {
    const rows = await tx.$queryRaw<Array<{ outcome: string; receipt: unknown }>>`
      SELECT * FROM public.oak_attendance_mark(${target}::uuid,${JSON.stringify(value)}::jsonb)`;
    const row = rows[0];
    if (rows.length !== 1 || !row) throw new ApiError("INTERNAL_ERROR");
    if (row.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
    if (row.outcome === "CONFLICT") throw new ApiError("ATTENDANCE_CONFLICT");
    if (row.outcome === "NOT_STARTED") throw new ApiError("ATTENDANCE_NOT_STARTED");
    if (row.outcome !== "OK") throw new ApiError("INTERNAL_ERROR");
    const result = receiptSchema.safeParse(row.receipt);
    if (!result.success || result.data.operationId !== value.operationId || result.data.sessionId !== target ||
      result.data.sessionVersion !== value.expectedSessionVersion || result.data.changes.length !== value.changes.length) throw new ApiError("INTERNAL_ERROR");
    for (const change of result.data.changes) {
      const requested = value.changes.find(item => item.assignmentId === change.assignmentId);
      if (!requested || requested.mark !== change.mark || requested.expectedAttendanceVersion + 1 !== change.version) throw new ApiError("INTERNAL_ERROR");
    }
    return result.data;
  } catch (error) { return databaseFailure(error); }
}

/**
 * Reconcile only the requesting Admin's original operation without issuing another mutation.
 * @param tx Verified authenticated transaction. @param operationId Original operation UUID.
 * @returns Curated original receipt, or null when no own committed receipt exists.
 * @throws Safe session/permission/validation errors or global-handler-safe database failures.
 * @remarks Read-only. A null result alone does not authorize inventing a replacement operation ID.
 */
export async function getAttendanceOperation(tx: Prisma.TransactionClient, operationId: string): Promise<AttendanceMarkReceipt | null> {
  const id = uuid.parse(operationId);
  try {
    const rows = await tx.$queryRaw<Array<{ receipt: unknown }>>`SELECT public.oak_attendance_operation(${id}::uuid) AS receipt`;
    if (rows.length !== 1) throw new ApiError("INTERNAL_ERROR");
    if (rows[0]?.receipt === null) return null;
    const result = receiptSchema.safeParse(rows[0]?.receipt);
    if (!result.success || result.data.operationId !== id) throw new ApiError("INTERNAL_ERROR");
    return result.data;
  } catch (error) { return databaseFailure(error); }
}
