import { adminFetch } from "../../../lib/admin-fetch";
import type { AdminAttendancePage, AdminAttendanceDetail, AdminAttendanceSession, AdminAttendanceStudent,
  AttendanceMark, AttendanceMarkReceipt, AttendancePackageBalance, MarkAttendanceRequest, MedicalCreditState } from "@shared/attendance";

/** Static browser feedback; failed writes with status0/5xx have an unknown commit result. */
export class AttendanceFailure extends Error {
  constructor(readonly status: number, message: string, readonly retryAfterSeconds = 0, readonly code: string | null = null) { super(message); }
}
const bad = (): never => { throw new AttendanceFailure(502, "Attendance data could not be verified. Reload current records."); };
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : bad();
const text = (v: unknown, max: number) => typeof v === "string" && v.trim().length > 0 && v.length <= max ? v : bad();
const uuid = (v: unknown) => typeof v === "string" && uuidPattern.test(v) ? v : bad();
const number = (v: unknown, min = 0, max = 2_147_483_647) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : bad();
const instant = (v: unknown) => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v ? v : bad();
const mark = (v: unknown): AttendanceMark => v === "Present" || v === "Absent" || v === "Unmarked" ? v : bad();
const credit = (v: unknown): MedicalCreditState | null => v === null || v === "Available" || v === "Void" || v === "Redeemed" ? v : bad();
const array = (v: unknown, max: number): unknown[] => Array.isArray(v) && v.length <= max ? v : bad();
function balance(v: unknown): AttendancePackageBalance {
  const r = object(v); const totalSessions = number(r.totalSessions, 10); const usedSessions = number(r.usedSessions);
  const remainingSessions = number(r.remainingSessions); const unconsumedReservations = number(r.unconsumedReservations);
  if (usedSessions + remainingSessions !== totalSessions || usedSessions + unconsumedReservations > totalSessions) return bad();
  return { totalSessions, usedSessions, remainingSessions, unconsumedReservations };
}
function session(v: unknown, retrievedAt: string): AdminAttendanceSession {
  const r = object(v); const startsAt = instant(r.startsAt); const endsAt = instant(r.endsAt); const counts = object(r.counts);
  const total = number(counts.total, 0, 10); const present = number(counts.present, 0, 10); const absent = number(counts.absent, 0, 10); const unmarked = number(counts.unmarked, 0, 10);
  if (endsAt <= startsAt || r.timezone !== "Asia/Manila" || r.status !== "Published" ||
    typeof r.canMark !== "boolean" || r.canMark !== (startsAt <= retrievedAt) || total !== present + absent + unmarked ||
    !["module-1-group", "module-2-group", "experienced-group", "experienced-elite"].includes(String(r.trainingKind))) return bad();
  const trainingKind = r.trainingKind as AdminAttendanceSession["trainingKind"];
  const program = r.program === null || r.program === "kyorugi" || r.program === "poomsae" || r.program === "mixed" ? r.program : bad();
  if ((trainingKind === "module-1-group" || trainingKind === "module-2-group") ? program !== null : program === null) return bad();
  return { id: uuid(r.id), version: number(r.version, 1), status: "Published", startsAt, endsAt, timezone: "Asia/Manila", trainingKind, program,
    coachName: text(r.coachName, 120), areaName: text(r.areaName, 120), canMark: r.canMark, counts: { total, present, absent, unmarked } };
}

/** Return the actual Manila date; display only, never a server eligibility/authorization decision. */
export function attendanceToday(value: string | number = Date.now()): string { return new Date(value).toLocaleDateString("en-CA", { timeZone: "Asia/Manila" }); }
/** Return a readable recorded class interval with12-hour Manila times and both dates when it spans midnight. */
export function attendanceTime(row: Pick<AdminAttendanceSession, "startsAt" | "endsAt">): string {
  const time = (value: string) => new Date(value).toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit", hour12: true }).toLowerCase();
  return `${time(row.startsAt)} – ${attendanceToday(row.startsAt) === attendanceToday(row.endsAt) ? "" : `${attendanceToday(row.endsAt)} · `}${time(row.endsAt)}`;
}
/** Return the recorded module/private label without inferring completion or future enrollment. */
export function attendanceTitle(row: AdminAttendanceSession): string {
  return row.trainingKind === "module-1-group" ? "Module 1 · Group Class" : row.trainingKind === "module-2-group" ? "Module 2 · Group Class"
    : `${row.trainingKind === "experienced-elite" ? "Elite Training" : "Regular Training"} · ${row.program === "mixed" ? "Mixed Program" : row.program === "kyorugi" ? "Kyorugi" : "Poomsae"} · ${row.trainingKind === "experienced-elite" ? "One-on-One Private Coaching" : "Group Class"}`;
}
/** Validate a canonical bounded calendar day without timezone rollover; pure, no I/O. */
export function attendanceDateValid(value: string): boolean {
  return /^\d{4}-\d\d-\d\d$/.test(value) && value >= "1900-01-01" && value <= "9998-12-31" &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}
/**
 * Curate one bounded, ordered day page from the fixed BFF response.
 * @param value Untrusted decoded JSON. @param date Requested Manila date.
 * @returns Validated public DTO only. @throws Static AttendanceFailure on wrong scope or malformed data. Pure.
 */
export function parseAttendancePage(value: unknown, date: string): AdminAttendancePage {
  const r = object(value); const retrievedAt = instant(r.retrievedAt); const items = array(r.items, 50).map(v => session(v, retrievedAt));
  if (r.date !== date || r.timezone !== "Asia/Manila" || new Set(items.map(row => row.id)).size !== items.length ||
    items.some((row, i) => attendanceToday(row.startsAt) !== date || (i > 0 && `${items[i - 1]!.startsAt}|${items[i - 1]!.id}` >= `${row.startsAt}|${row.id}`))) return bad();
  const nextCursor = r.nextCursor === null ? null : text(r.nextCursor, 1024);
  return { date, timezone: "Asia/Manila", retrievedAt, items, nextCursor };
}
/**
 * Curate the exact selected started roster and its balances, excluding unknown/private fields.
 * @param value Untrusted JSON. @param id Requested class UUID.
 * @returns Validated detail. @throws Static AttendanceFailure for wrong class, counters or accounting. Pure.
 */
export function parseAttendanceDetail(value: unknown, id: string): AdminAttendanceDetail {
  const r = object(value); const retrievedAt = instant(r.retrievedAt); const selected = session(r.session, retrievedAt);
  const roster: AdminAttendanceStudent[] = array(r.roster, 10).map(value => {
    const row = object(value); const attendanceId = row.attendanceId === null ? null : uuid(row.attendanceId);
    const attendanceVersion = number(row.attendanceVersion); const savedMark = mark(row.mark);
    if (attendanceId === null ? attendanceVersion !== 0 || savedMark !== "Unmarked" : attendanceVersion === 0) return bad();
    return { assignmentId: uuid(row.assignmentId), studentId: uuid(row.studentId), studentName: text(row.studentName, 201), entitlementId: uuid(row.entitlementId),
      attendanceId, attendanceVersion, mark: savedMark, balance: balance(row.balance), medicalCreditState: credit(row.medicalCreditState) };
  });
  if (selected.id !== id || !selected.canMark || roster.length !== selected.counts.total || new Set(roster.map(row => row.assignmentId)).size !== roster.length ||
    new Set(roster.map(row => row.studentId)).size !== roster.length || roster.some((row, i) => i > 0 && roster[i - 1]!.assignmentId >= row.assignmentId) ||
    roster.filter(row => row.mark === "Present").length !== selected.counts.present || roster.filter(row => row.mark === "Absent").length !== selected.counts.absent ||
    roster.filter(row => row.mark === "Unmarked").length !== selected.counts.unmarked) return bad();
  return { retrievedAt, session: selected, roster };
}
/**
 * Validate an original committed receipt and bind it to an optional reviewed request.
 * @param value Unknown JSON. @param intent Original class/request, including its stable operation UUID.
 * @returns Curated receipt. @throws Static AttendanceFailure if recovery/save returns a different intent. Pure.
 */
export function parseAttendanceReceipt(value: unknown, intent?: { sessionId: string; request: MarkAttendanceRequest }): AttendanceMarkReceipt {
  const r = object(value); const changes = array(r.changes, 10).map(value => {
    const row = object(value); const delta = number(row.debitDelta, -1, 1) as -1 | 0 | 1;
    return { assignmentId: uuid(row.assignmentId), attendanceId: uuid(row.attendanceId), revisionId: uuid(row.revisionId), entryId: uuid(row.entryId),
      medicalCreditRevisionId: row.medicalCreditRevisionId === null ? null : uuid(row.medicalCreditRevisionId), version: number(row.version, 1), mark: mark(row.mark),
      debitDelta: delta, balance: balance(row.balance), medicalCreditState: credit(row.medicalCreditState) };
  });
  if (!changes.length || new Set(changes.map(row => row.assignmentId)).size !== changes.length) return bad();
  const receipt: AttendanceMarkReceipt = { operationId: uuid(r.operationId), sessionId: uuid(r.sessionId), sessionVersion: number(r.sessionVersion, 1), changes };
  if (intent && (receipt.operationId !== intent.request.operationId || receipt.sessionId !== intent.sessionId || receipt.sessionVersion !== intent.request.expectedSessionVersion ||
    changes.length !== intent.request.changes.length || changes.some(row => {
      const requested = intent.request.changes.find(item => item.assignmentId === row.assignmentId);
      return !requested || requested.mark !== row.mark || requested.expectedAttendanceVersion + 1 !== row.version;
    }))) return bad();
  return receipt;
}

/** Per-screen transport contract; implementations return validated DTOs and never automatically retry. */
export type AttendanceClient = {
  list(date: string, cursor: string | null, interactive: boolean): Promise<AdminAttendancePage>;
  detail(id: string, interactive: boolean): Promise<AdminAttendanceDetail>;
  save(sessionId: string, input: MarkAttendanceRequest): Promise<AttendanceMarkReceipt>;
  operation(sessionId: string, input: MarkAttendanceRequest): Promise<AttendanceMarkReceipt | null>;
  identity(): Promise<string>;
};
/**
 * Create account-page-local same-origin transport with12second timeout and Retry-After backpressure.
 * @returns Fixed read/save/recovery/session methods; no bearer/cookie access or persistent cache.
 * @throws Methods reject safe AttendanceFailure. Writes are attempted once;0/5xx is uncertain.
 * @remarks Uses existing HttpOnly BFF routes, actual8KiB request bound and no-store credentials.
 */
export function createAttendanceClient(): AttendanceClient {
  let retryAt = 0;
  async function request(url: string, body?: MarkAttendanceRequest): Promise<unknown> {
    if (Date.now() < retryAt) throw new AttendanceFailure(429, "Wait before retrying. Your choices are kept.", Math.ceil((retryAt - Date.now()) / 1000));
    const encoded = body ? JSON.stringify(body) : undefined;
    if (encoded && new TextEncoder().encode(encoded).byteLength > 8192) throw new AttendanceFailure(413, "This batch has too much correction text. Save fewer Students at a time.");
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await adminFetch(url, { method: body ? "POST" : "GET", credentials: "same-origin", cache: "no-store", signal: controller.signal,
        headers: { "Content-Type": "application/json" }, ...(encoded === undefined ? {} : { body: encoded }) });
      if (response.status === 429) {
        const header = response.headers.get("Retry-After") ?? ""; const seconds = /^\d{1,5}$/.test(header) ? Math.max(1, Number(header)) : 60;
        retryAt = Date.now() + seconds * 1000;
        throw new AttendanceFailure(429, "Too many requests. Wait before explicitly retrying; your choices are kept.", seconds);
      }
      let value: unknown = null;
      try { value = await response.json(); } catch { if (response.ok) throw new AttendanceFailure(502, "Attendance response could not be verified."); }
      if (!response.ok) {
        const code = value && typeof value === "object" && "code" in value && ["ATTENDANCE_CONFLICT", "ATTENDANCE_NOT_STARTED"].includes(String(value.code)) ? String(value.code) : null;
        throw new AttendanceFailure(response.status, response.status === 401 ? "Your Admin session ended. Sign in again."
          : response.status === 403 ? "Admin access is unavailable for this session."
          : code === "ATTENDANCE_NOT_STARTED" ? "Attendance opens when the class starts. Reload its availability then."
          : response.status === 409 ? "Attendance changed. Reload the roster and review your preserved choices."
          : response.status === 400 ? "Check your choices and correction reasons."
          : response.status === 413 ? "This batch is too large. Save fewer Students at a time."
          : "Attendance could not be confirmed. Please retry the appropriate action.", 0, code);
      }
      return value;
    } catch (error) {
      if (error instanceof AttendanceFailure) throw error;
      throw new AttendanceFailure(0, "Could not connect or the request timed out. Your choices are kept.");
    } finally { clearTimeout(timer); }
  }
  return {
    async list(date, cursor, interactive) {
      if (!attendanceDateValid(date)) throw new AttendanceFailure(400, "Choose a valid date.");
      const query = new URLSearchParams({ date, limit: "20", activity: interactive ? "interactive" : "background", ...(cursor ? { cursor } : {}) });
      return parseAttendancePage(await request(`/api/admin/attendance/sessions?${query}`), date);
    },
    async detail(id, interactive) { return parseAttendanceDetail(await request(`/api/admin/attendance/sessions/${uuid(id)}?activity=${interactive ? "interactive" : "background"}`), id); },
    async save(sessionId, input) { return parseAttendanceReceipt(await request(`/api/admin/attendance/sessions/${uuid(sessionId)}/marks`, input), { sessionId, request: input }); },
    async operation(sessionId, input) {
      const value = await request(`/api/admin/attendance/operations/${uuid(input.operationId)}`);
      return value === null ? null : parseAttendanceReceipt(value, { sessionId, request: input });
    },
    async identity() {
      const row = object(await request("/api/auth/admin/session")); const user = object(row.user);
      if (user.role !== "ADMIN" || user.status !== "ACTIVE") throw new AttendanceFailure(403, "Admin access changed. Reload your session.");
      return uuid(user.id);
    },
  };
}

/** One safe unsaved mark/reason, keyed only by a loaded assignment UUID. */
export type AttendanceChoice = Readonly<{ mark: AttendanceMark; reason: string }>;
/** Reviewed per-assignment effects; balances are estimates from the selected snapshot, not authorization. */
export type AttendanceReview = Readonly<{ sessionId: string; request: MarkAttendanceRequest; rows: readonly Readonly<{
  assignmentId: string; studentName: string; before: AttendanceMark; after: AttendanceMark; delta: -1 | 0 | 1;
  usedBefore: number; usedAfter: number; remainingBefore: number; remainingAfter: number; reservedAfter: number; voidCredit: boolean;
}>[] }>;
/**
 * Derive an explicit changed-only batch and reviewed balance effects without mutating the loaded source.
 * @param detail Current validated started roster. @param choices Safe user drafts. @param operationId Fresh cryptographic intent ID.
 * @returns Review/request, with correction reasons only when needed.
 * @throws Safe validation/conflict feedback for no changes, missing reasons or impossible projections. Pure.
 */
export function buildAttendanceReview(detail: AdminAttendanceDetail, choices: Readonly<Record<string, AttendanceChoice>>, operationId: string): AttendanceReview {
  const rows: AttendanceReview["rows"][number][] = []; const changes: MarkAttendanceRequest["changes"][number][] = [];
  for (const row of detail.roster) {
    const choice = choices[row.assignmentId]; if (!choice || choice.mark === row.mark) continue;
    const reason = choice.reason.trim();
    if (row.attendanceVersion > 0 && (reason.length < 1 || reason.length > 300)) throw new AttendanceFailure(400, `Enter a correction reason for ${row.studentName} (1–300 characters).`);
    const delta = (Number(choice.mark !== "Unmarked") - Number(row.mark !== "Unmarked")) as -1 | 0 | 1;
    const usedAfter = row.balance.usedSessions + delta; const remainingAfter = row.balance.remainingSessions - delta; const reservedAfter = row.balance.unconsumedReservations - delta;
    if (usedAfter < 0 || remainingAfter < 0 || reservedAfter < 0) throw new AttendanceFailure(409, "Balances changed. Reload the roster before reviewing again.");
    changes.push({ assignmentId: row.assignmentId, expectedAttendanceVersion: row.attendanceVersion, mark: choice.mark,
      ...(row.attendanceVersion > 0 ? { correctionReason: reason } : {}) });
    rows.push({ assignmentId: row.assignmentId, studentName: row.studentName, before: row.mark, after: choice.mark, delta,
      usedBefore: row.balance.usedSessions, usedAfter, remainingBefore: row.balance.remainingSessions, remainingAfter, reservedAfter,
      voidCredit: row.mark === "Absent" && choice.mark !== "Absent" && row.medicalCreditState === "Available" });
  }
  if (!rows.length) throw new AttendanceFailure(400, "Choose at least one different attendance mark to review.");
  return { sessionId: detail.session.id, request: { operationId: uuid(operationId), expectedSessionVersion: detail.session.version, confirmed: true, changes }, rows };
}
/** Generate a cryptographic UUIDv4 using browser APIs, including LAN contexts lacking randomUUID; no weak random fallback. */
export function attendanceOperationId(): string {
  if (typeof globalThis.crypto?.getRandomValues !== "function") throw new AttendanceFailure(400, "A secure save reference could not be created. Use a supported browser.");
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16)); bytes[6] = (bytes[6]! & 15) | 64; bytes[8] = (bytes[8]! & 63) | 128;
  const hex = [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
