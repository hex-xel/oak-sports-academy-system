import type { AttendanceFilter, OwnAttendancePage, OwnAttendanceSession, OwnAttendanceSummary } from "@oak/shared";
import { api, ApiClientError } from "./api";

const fail = (): never => { throw new ApiClientError("INVALID_RESPONSE"); };
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : fail();
const id = (v: unknown): string => typeof v === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v) ? v : fail();
const integer = (v: unknown): number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fail();
const instant = (v: unknown): string => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v ? v : fail();
const name = (v: unknown): string => typeof v === "string" && v.trim().length > 0 && v.length <= 200 && !/[\u0000-\u001f]/.test(v) ? v : fail();

/** Return the actual inclusive Manila calendar month; throws for unsupported month hints, with no I/O. */
export function attendanceMonth(month: string): { from: string; to: string } {
  if (!/^(?:19\d{2}|[2-9]\d{3})-(?:0[1-9]|1[0-2])$/.test(month) || month > "9998-12") return fail();
  const date = new Date(`${month}-01T00:00:00.000Z`); date.setUTCMonth(date.getUTCMonth() + 1); date.setUTCDate(0);
  return { from: `${month}-01`, to: date.toISOString().slice(0, 10) };
}
/** Derive the current Manila month independent of the device timezone; no I/O. */
export function attendanceToday(now = Date.now()): string { return new Date(now + 8 * 3_600_000).toISOString().slice(0, 7); }

function scope(value: unknown, userId: string, month: string) {
  const r = object(value); const range = attendanceMonth(month);
  if (id(r.studentId) !== id(userId) || r.from !== range.from || r.to !== range.to || r.timezone !== "Asia/Manila") fail();
  return { r, studentId: userId, ...range, timezone: "Asia/Manila" as const, retrievedAt: instant(r.retrievedAt) };
}
/** Validate and curate own monthly counts and separate current-package balances; throws safe decoding errors. */
export function parseAttendanceSummary(value: unknown, userId: string, month: string): OwnAttendanceSummary {
  const { r, ...base } = scope(value, userId, month);
  const present = integer(r.present), absent = integer(r.absent), unmarked = integer(r.unmarked), markedCount = integer(r.markedCount);
  const rate = markedCount ? Math.round(10000 * present / markedCount) / 100 : null;
  if (markedCount !== present + absent || r.attendanceRate !== rate) fail();
  const b = r.balance === null ? null : object(r.balance);
  const balance = b === null ? null : { totalSessions: integer(b.totalSessions), usedSessions: integer(b.usedSessions),
    remainingSessions: integer(b.remainingSessions), unconsumedReservations: integer(b.unconsumedReservations) };
  if (balance && (balance.totalSessions < 10 || balance.totalSessions > 2_147_483_647 || balance.usedSessions + balance.remainingSessions !== balance.totalSessions || balance.unconsumedReservations > balance.remainingSessions)) fail();
  const availability = balance === null ? "not-enrolled" : present + absent + unmarked ? "records" : "no-records";
  const availableMedicalCredits = integer(r.availableMedicalCredits);
  if (r.availability !== availability || (!balance && (present + absent + unmarked + availableMedicalCredits !== 0))) fail();
  return { ...base, present, absent, unmarked, markedCount, attendanceRate: rate, balance, availability, availableMedicalCredits };
}
/** Compare stable descending-history keys without locale-dependent collation; positive means newer. */
export function compareAttendance(a: OwnAttendanceSession, b: OwnAttendanceSession): number {
  for (const key of ["startsAt", "sessionId", "assignmentId"] as const) if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  return 0;
}
/** Validate own range/filter, started rows, ordering and safe previews; discard private extra fields. */
export function parseAttendancePage(value: unknown, userId: string, month: string, filter: AttendanceFilter): OwnAttendancePage {
  const { r, ...base } = scope(value, userId, month);
  if (!["all", "present", "absent", "unmarked"].includes(filter) || r.filter !== filter || !Array.isArray(r.items) || r.items.length > 50) return fail();
  const items = r.items.map((v): OwnAttendanceSession => {
    const row = object(v); const startsAt = instant(row.startsAt), endsAt = instant(row.endsAt);
    const day = new Date(Date.parse(startsAt) + 8 * 3_600_000).toISOString().slice(0, 10);
    const mark = row.mark; const kind = row.trainingKind; const program = row.program;
    if (day < base.from || day > base.to || startsAt > base.retrievedAt || endsAt <= startsAt || row.timezone !== "Asia/Manila" ||
      (mark !== "Unmarked" && mark !== "Present" && mark !== "Absent") || (filter !== "all" && mark.toLowerCase() !== filter) ||
      (kind !== "module-1-group" && kind !== "module-2-group" && kind !== "experienced-group" && kind !== "experienced-elite") || (program !== null && program !== "kyorugi" && program !== "poomsae" && program !== "mixed") ||
      ((kind === "module-1-group" || kind === "module-2-group") ? program !== null : program === null)) return fail();
    const attendanceId = row.attendanceId === null ? null : id(row.attendanceId); const attendanceVersion = integer(row.attendanceVersion);
    if ((attendanceId === null) !== (attendanceVersion === 0) || (!attendanceId && mark !== "Unmarked")) fail();
    const req = row.request === null ? null : object(row.request);
    if (req && (mark !== "Absent" || !["Pending", "Approved", "Rejected"].includes(String(req.state)) || integer(req.version) < 1)) fail();
    const request: OwnAttendanceSession["request"] = req ? { id: id(req.id), version: integer(req.version), state: req.state as "Pending" | "Approved" | "Rejected" } : null;
    if (row.previousRequestId !== undefined && row.previousRequestId !== null && (!attendanceId || id(row.previousRequestId) === request?.id)) return fail();
    const credit = row.medicalCreditState;
    if (credit !== null && credit !== "Available" && credit !== "Void" && credit !== "Redeemed") return fail();
    if (credit === "Available" && mark !== "Absent") fail();
    return { assignmentId: id(row.assignmentId), sessionId: id(row.sessionId), startsAt, endsAt, timezone: "Asia/Manila", trainingKind: kind, program,
      coachName: name(row.coachName), areaName: name(row.areaName), attendanceId, attendanceVersion, mark, request, medicalCreditState: credit,
      ...(row.previousRequestId === undefined ? {} : { previousRequestId: row.previousRequestId === null ? null : id(row.previousRequestId) }) };
  });
  if (new Set(items.map(r => r.assignmentId)).size !== items.length || new Set(items.map(r => r.sessionId)).size !== items.length ||
    items.some((row, i) => i > 0 && compareAttendance(items[i - 1]!, row) <= 0)) fail();
  const cursor = r.nextCursor;
  if (cursor !== null && (typeof cursor !== "string" || !/^[A-Za-z0-9_-]{1,2048}$/.test(cursor) || !items.length)) return fail();
  return { ...base, filter, items, nextCursor: cursor };
}
/** Fetch the own monthly summary; only an explicit action renews activity, never a background read. */
export async function fetchAttendanceSummary(userId: string, month: string, interactive: boolean): Promise<OwnAttendanceSummary> {
  id(userId); const { from, to } = attendanceMonth(month);
  return parseAttendanceSummary(await api.request(`/student/attendance/summary?from=${from}&to=${to}${interactive ? "&activity=interactive" : ""}`, "GET"), userId, month);
}
/** Fetch a bounded own history page using an opaque server cursor; no target identity is sent. */
export async function fetchAttendancePage(userId: string, month: string, filter: AttendanceFilter, cursor: string | null, interactive: boolean): Promise<OwnAttendancePage> {
  id(userId); const { from, to } = attendanceMonth(month);
  if (!["all", "present", "absent", "unmarked"].includes(filter) || (cursor !== null && !/^[A-Za-z0-9_-]{1,2048}$/.test(cursor))) fail();
  return parseAttendancePage(await api.request(`/student/attendance?from=${from}&to=${to}&filter=${filter}&limit=50${cursor ? `&cursor=${cursor}` : ""}${interactive ? "&activity=interactive" : ""}`, "GET"), userId, month, filter);
}
