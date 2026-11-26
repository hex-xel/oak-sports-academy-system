import { api, ApiClientError } from "./api";

/** Recorded own absence decision, with safe reviewer feedback and historical-state context. */
export type AttendanceNotification = Readonly<{ id: string; requestId: string; attendanceId: string;
  createdAt: string; startsAt: string; trainingKind: "module-1-group" | "module-2-group" | "experienced-group" | "experienced-elite";
  program: "kyorugi" | "poomsae" | "mixed" | null; decision: "ApproveMedical" | "Reject"; reason: string; historical: boolean }>;
/** Bounded own decision page; the cursor is an immutable decision UUID. */
export type AttendanceNotificationPage = Readonly<{ studentId: string; retrievedAt: string;
  items: readonly AttendanceNotification[]; nextCursor: string | null }>;
const fail = (): never => { throw new ApiClientError("INVALID_RESPONSE"); };
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : fail();
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const id = (v: unknown): string => typeof v === "string" && uuid.test(v) ? v : fail();
const instant = (v: unknown): string => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v ? v : fail();
/** Validate owner, bounded recorded decisions and stable ordering; discard all extra/private fields. */
export function parseAttendanceNotifications(value: unknown, userId: string): AttendanceNotificationPage {
  const row = object(value);
  if (id(row.studentId) !== id(userId) || !Array.isArray(row.items) || row.items.length > 50) return fail();
  const retrievedAt = instant(row.retrievedAt);
  const items = row.items.map((v): AttendanceNotification => {
    const r = object(v); const trainingKind = r.trainingKind, program = r.program, decision = r.decision;
    if ((trainingKind !== "module-1-group" && trainingKind !== "module-2-group" && trainingKind !== "experienced-group" && trainingKind !== "experienced-elite") ||
      (program !== null && program !== "kyorugi" && program !== "poomsae" && program !== "mixed") ||
      ((trainingKind === "module-1-group" || trainingKind === "module-2-group") ? program !== null : program === null) ||
      (decision !== "ApproveMedical" && decision !== "Reject") || typeof r.historical !== "boolean" ||
      typeof r.reason !== "string" || !r.reason.trim() || r.reason.length > 300) return fail();
    const createdAt = instant(r.createdAt);
    if (createdAt > retrievedAt) return fail();
    return { id: id(r.id), requestId: id(r.requestId), attendanceId: id(r.attendanceId), createdAt,
      startsAt: instant(r.startsAt), trainingKind, program, decision, historical: r.historical, reason: r.reason };
  });
  const nextCursor = row.nextCursor === null ? null : id(row.nextCursor);
  if (new Set(items.map(item => item.id)).size !== items.length ||
    (nextCursor !== null && nextCursor !== items.at(-1)?.id) || items.some((item, i) => {
      const previous = items[i - 1];
      return !!previous && (previous.createdAt < item.createdAt || (previous.createdAt === item.createdAt && previous.id <= item.id));
    })) return fail();
  return { studentId: userId, retrievedAt, items, nextCursor };
}
/**
 * Fetch one own decision page using the authenticated timeout/401 transport.
 * @param userId Current account for validation. @param cursor Optional own decision cursor.
 * @param interactive Explicit successful user refresh. @param isCurrent Optional account-generation guard.
 * @returns Validated own decision page. @throws Safe transport/validation/session errors; no automatic retry or acknowledgement.
 */
export async function fetchAttendanceNotifications(userId: string, cursor: string | null = null, interactive = false,isCurrent?:()=>boolean): Promise<AttendanceNotificationPage> {
  if (cursor !== null && !uuid.test(cursor)) throw new ApiClientError("API_CONFIGURATION");
  return parseAttendanceNotifications(await api.request(`/student/attendance/notifications?limit=20${cursor ? `&cursor=${cursor}` : ""}${interactive ? "&activity=interactive" : ""}`, "GET",undefined,true,undefined,false,isCurrent), userId);
}
