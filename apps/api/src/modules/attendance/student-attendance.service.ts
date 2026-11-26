import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { OwnAttendancePage, OwnAttendanceSummary, OwnAbsenceRequestDetail } from "@oak/shared";
import { ApiError, SessionContextError } from "../../middleware/error-handler.js";
import { attendanceHistoryQuerySchema, attendanceSummaryQuerySchema, ownAbsenceRequestQuerySchema } from "./attendance.schemas.js";

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const count = z.number().int().min(0).max(2_147_483_647);
const instant = z.string().datetime({ precision: 3 }).refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const mark = z.enum(["Unmarked", "Present", "Absent"]);
const requestState = z.enum(["Pending", "Approved", "Rejected"]);
const balance = z.object({ totalSessions: z.number().int().min(10).max(2_147_483_647), usedSessions: count, remainingSessions: count, unconsumedReservations: count }).strict()
  .refine(row => row.usedSessions + row.remainingSessions === row.totalSessions && row.usedSessions + row.unconsumedReservations <= row.totalSessions);
const historyRow = z.object({ assignmentId: uuid, sessionId: uuid, startsAt: instant, endsAt: instant, timezone: z.literal("Asia/Manila"),
  trainingKind: z.enum(["module-1-group", "module-2-group", "experienced-group", "experienced-elite"]), program: z.enum(["kyorugi", "poomsae", "mixed"]).nullable(),
  coachName: z.string().min(1).max(120), areaName: z.string().min(1).max(120), attendanceId: uuid.nullable(), attendanceVersion: count,
  mark, request: z.object({ id: uuid, version: count.min(1), state: requestState }).strict().nullable(), medicalCreditState: z.enum(["Available", "Void", "Redeemed"]).nullable(), previousRequestId: uuid.nullable().default(null),
}).strict().refine(row => row.endsAt > row.startsAt && ((row.trainingKind === "module-1-group" || row.trainingKind === "module-2-group") ? row.program === null : row.program !== null) &&
  (row.attendanceId === null ? row.attendanceVersion === 0 && row.mark === "Unmarked" : row.attendanceVersion > 0) &&
  (row.request === null || row.mark === "Absent") && (row.medicalCreditState !== "Available" || row.mark === "Absent") &&
  (row.previousRequestId === null || (row.attendanceId !== null && row.previousRequestId !== row.request?.id)));
const cursor = z.object({ studentId: uuid, from: z.string(), to: z.string(), filter: z.enum(["all", "present", "absent", "unmarked"]),
  assignmentId: uuid, sessionId: uuid, startsAt: instant }).strict();
const page = z.object({ studentId: uuid, from: z.string(), to: z.string(), filter: cursor.shape.filter, timezone: z.literal("Asia/Manila"),
  retrievedAt: instant, items: z.array(historyRow).max(50), cursor: cursor.nullable() }).strict();
const summary = z.object({ studentId: uuid, from: z.string(), to: z.string(), timezone: z.literal("Asia/Manila"), retrievedAt: instant,
  availability: z.enum(["not-enrolled", "no-records", "records"]), present: count, absent: count, unmarked: count, markedCount: count,
  attendanceRate: z.number().min(0).max(100).nullable(), balance: balance.nullable(), availableMedicalCredits: count,
}).strict().refine(row => row.markedCount === row.present + row.absent &&
  (row.markedCount === 0 ? row.attendanceRate === null : row.attendanceRate === Math.round(10000 * row.present / row.markedCount) / 100) &&
  (row.availability === "not-enrolled" ? row.balance === null && row.present + row.absent + row.unmarked === 0 && row.availableMedicalCredits === 0
    : row.balance !== null && (row.availability === "no-records" ? row.present + row.absent + row.unmarked === 0 : row.present + row.absent + row.unmarked > 0)));
const ownRequest = z.object({ id: uuid, version: count.min(1), state: requestState, explanation: z.string().trim().min(1).max(500), createdAt: instant,
  supersededAt: instant.nullable(), evidence: z.object({ id: uuid, mimeType: z.enum(["image/jpeg", "image/png"]), byteSize: count.min(5120).max(5242880) }).strict().nullable(),
  decision: z.object({ decision: z.enum(["ApproveMedical", "Reject"]), reason: z.string().trim().min(1).max(300), createdAt: instant }).strict().nullable(),
}).strict().refine(row => row.state === "Pending" ? row.decision === null : row.decision !== null && (row.state === "Approved" ? row.decision.decision === "ApproveMedical" : row.decision.decision === "Reject"));
const requestDetail = z.object({ studentId: uuid, retrievedAt: instant, attendanceId: uuid, attendanceVersion: count.min(1), mark,
  request: ownRequest, history: z.array(ownRequest).max(50), nextCursor: uuid.nullable(), medicalCreditState: z.enum(["Available", "Void", "Redeemed"]).nullable().default(null) }).strict()
  .refine(row => row.medicalCreditState !== "Available" || row.mark === "Absent");
/** Shared backend response boundary for own/Admin selected explanation text and safe evidence/feedback metadata. */
export const ownAbsenceRequestResponseSchema = ownRequest;

async function student(tx: Prisma.TransactionClient): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ id: string; role: string }>>`SELECT id,role FROM public.users WHERE id=public.oak_current_user_id()`;
  if (rows.length !== 1 || rows[0]?.role !== "STUDENT") throw new ApiError("FORBIDDEN");
  return rows[0].id;
}
function result(rows: Array<{ outcome: string; payload: unknown }>): unknown {
  if (rows.length !== 1 || !rows[0]) throw new ApiError("INTERNAL_ERROR");
  if (rows[0].outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
  if (rows[0].outcome === "CONFLICT") throw new ApiError("ATTENDANCE_CONFLICT");
  if (rows[0].outcome !== "OK") throw new ApiError("INTERNAL_ERROR");
  return rows[0].payload;
}
function failure(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010") {
    if (error.meta?.["code"] === "28000") throw new SessionContextError();
    if (error.meta?.["code"] === "42501") throw new ApiError("FORBIDDEN");
    if (error.meta?.["code"] === "22023") throw new ApiError("VALIDATION_ERROR");
  }
  throw error;
}
const day = (value: string) => new Date(Date.parse(value) + 8 * 3_600_000).toISOString().slice(0, 10);
const key = (row: { startsAt: string; sessionId: string; assignmentId: string }) => `${row.startsAt}|${row.sessionId}|${row.assignmentId}`;

/**
 * Read one own descending started-class page with a range/filter/identity-bound cursor.
 * @param tx Verified Student transaction. @param input Strict inclusive Manila range, filter and bounded pagination/activity.
 * @returns Curated own history, excluding classmates, medical text, evidence keys and internal accounting data.
 * @throws Safe validation/conflict/permission/integrity errors. SELECT-only; no renewal, attendance or medical mutation.
 */
export async function listOwnAttendance(tx: Prisma.TransactionClient, input: unknown): Promise<OwnAttendancePage> {
  const query = attendanceHistoryQuerySchema.parse(input); const owner = await student(tx);
  let anchor: z.infer<typeof cursor> | null = null;
  if (query.cursor) {
    try {
      const bytes = Buffer.from(query.cursor, "base64url");
      if (bytes.toString("base64url") !== query.cursor) throw new Error();
      anchor = cursor.parse(JSON.parse(bytes.toString("utf8")));
    } catch { throw new ApiError("VALIDATION_ERROR"); }
    if (anchor.studentId !== owner || anchor.from !== query.from || anchor.to !== query.to || anchor.filter !== query.filter) throw new ApiError("ATTENDANCE_CONFLICT");
  }
  try {
    const rows = await tx.$queryRaw<Array<{ outcome: string; payload: unknown }>>`SELECT * FROM public.oak_attendance_student_history(
      ${query.from}::date,${query.to}::date,${query.filter}::text,${anchor ? JSON.stringify(anchor) : null}::jsonb,${query.limit}::integer)`;
    const parsed = page.safeParse(result(rows)); if (!parsed.success) throw new ApiError("INTERNAL_ERROR");
    const value = parsed.data;
    if (value.studentId !== owner || value.from !== query.from || value.to !== query.to || value.filter !== query.filter || value.items.length > query.limit ||
      new Set(value.items.map(row => row.assignmentId)).size !== value.items.length || value.items.some((row, i) =>
        row.startsAt > value.retrievedAt || day(row.startsAt) < query.from || day(row.startsAt) > query.to ||
        (query.filter !== "all" && row.mark.toLowerCase() !== query.filter) || (i > 0 && key(value.items[i - 1]!) <= key(row)) || (anchor && key(row) >= key(anchor)))) throw new ApiError("INTERNAL_ERROR");
    const last = value.items.at(-1); const next = value.cursor;
    if (next && (!last || next.studentId !== owner || next.from !== query.from || next.to !== query.to || next.filter !== query.filter || key(next) !== key(last))) throw new ApiError("INTERNAL_ERROR");
    const { cursor: _cursor, ...output } = value;
    return { ...output, nextCursor: next ? Buffer.from(JSON.stringify(next)).toString("base64url") : null };
  } catch (error) { return failure(error); }
}

/**
 * Read own range counts before status filtering and the current package balance.
 * @param tx Verified Student transaction. @param input Inclusive Manila range/activity; no cursor/status/owner overrides.
 * @returns Marked-only percentage or null, explicit empty/enrollment state and future-only credit count.
 * @throws Safe validation/auth/integrity errors. SELECT-only; expired package evidence remains historical, not renewed.
 */
export async function getOwnAttendanceSummary(tx: Prisma.TransactionClient, input: unknown): Promise<OwnAttendanceSummary> {
  const query = attendanceSummaryQuerySchema.parse(input); const owner = await student(tx);
  try {
    const rows = await tx.$queryRaw<Array<{ outcome: string; payload: unknown }>>`SELECT * FROM public.oak_attendance_student_summary(${query.from}::date,${query.to}::date)`;
    const parsed = summary.safeParse(result(rows));
    if (!parsed.success || parsed.data.studentId !== owner || parsed.data.from !== query.from || parsed.data.to !== query.to) throw new ApiError("INTERNAL_ERROR");
    return parsed.data;
  } catch (error) { return failure(error); }
}

/**
 * Read one own explanation and bounded descending same-episode versions.
 * @param tx Verified Student transaction. @param requestId Selected own request UUID. @param input Bounded version cursor/activity.
 * @returns Own text/safe review feedback and Ready-image metadata, with no storage keys or Admin identity.
 * @throws Identical conflict for foreign/missing requests or wrong-episode cursors; safe auth/validation failures.
 * @remarks Own read-only projection of existing rows; evidence viewing/submission and Admin decisions use separate protected routes.
 */
export async function getOwnAbsenceRequest(tx: Prisma.TransactionClient, requestId: string, input: unknown): Promise<OwnAbsenceRequestDetail> {
  const id = uuid.parse(requestId); const query = ownAbsenceRequestQuerySchema.parse(input); const owner = await student(tx);
  try {
    const rows = await tx.$queryRaw<Array<{ outcome: string; payload: unknown }>>`SELECT * FROM public.oak_attendance_student_request(${id}::uuid,${query.cursor ?? null}::uuid,${query.limit}::integer)`;
    const parsed = requestDetail.safeParse(result(rows));
    if (!parsed.success || parsed.data.studentId !== owner || parsed.data.request.id !== id || parsed.data.history.length > query.limit ||
      new Set(parsed.data.history.map(row => row.id)).size !== parsed.data.history.length || parsed.data.history.some((row, i, all) => i > 0 && all[i - 1]!.version <= row.version) ||
      (parsed.data.nextCursor !== null && parsed.data.nextCursor !== parsed.data.history.at(-1)?.id)) throw new ApiError("INTERNAL_ERROR");
    return parsed.data;
  } catch (error) { return failure(error); }
}
