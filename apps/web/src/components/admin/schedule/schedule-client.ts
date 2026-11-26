import { adminFetch } from "../../../lib/admin-fetch";
import type { WeeklyScheduleRecommendation } from "@shared/scheduling";

/** Safe browser failure; status0/5xx after mutation means an unknown commit result. */
export class ScheduleFailure extends Error {
  constructor(readonly status: number, message: string, readonly retryAfterSeconds: number | null = null, readonly code: string | null = null) { super(message); }
}
let blockedUntil = 0;
/**
 * Fetch only the same-origin Schedule BFF with a bounded timeout; never automatically retries.
 * @param path Fixed Schedule suffix. @param method Fixed read/mutation method. @param body Strict reviewed input.
 * @returns Parsed server JSON. @throws Safe ScheduleFailure for timeout, auth, validation or service error.
 * @remarks Credentials stay in the HttpOnly cookie; no token access, logging or persistent private cache.
 */
export async function scheduleRequest<T>(path: string, method: "GET" | "POST" | "PATCH" = "GET", body?: object): Promise<T> {
  if (Date.now() < blockedUntil) throw new ScheduleFailure(429, "The request limit is still active. Your choices are preserved.", Math.ceil((blockedUntil - Date.now()) / 1000));
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await adminFetch(`/api/admin/schedule/${path}`, { method, cache: "no-store", signal: controller.signal,
      headers: { "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (response.status === 429) {
      const header = response.headers.get("Retry-After") ?? "";
      const seconds = /^\d{1,5}$/.test(header) ? Math.max(1, Number(header)) : 60;
      blockedUntil = Math.max(blockedUntil, Date.now() + seconds * 1000);
      throw new ScheduleFailure(429, "The request limit was reached. Your choices are preserved; wait for the retry countdown.", seconds);
    }
    const result: unknown = await response.json();
    const code = result && typeof result === "object" && "code" in result && typeof result.code === "string" && ["NO_FEASIBLE_SCHEDULE", "SCHEDULE_INELIGIBLE", "SCHEDULE_CONFLICT", "SCHEDULE_ASSESSMENT_CONFLICT"].includes(result.code) ? result.code : null;
    if (!response.ok) throw new ScheduleFailure(response.status, code === "NO_FEASIBLE_SCHEDULE" ? "No complete schedule fits this week. Review existing reservations and available classes; manual scheduling remains available."
      : code === "SCHEDULE_ASSESSMENT_CONFLICT" ? "This booking conflicts with an assessment, evaluation or class. Choose another time or review its participants."
      : response.status === 409 ? path.startsWith("availability") ? "Availability was not saved. Check for an identical window, changed records, or classes that must stay covered. Reload current windows before trying again." : "The schedule or eligibility changed. Reload current details and review your choices."
      : response.status === 400 ? "Check the fields and try again. Dates, resources and the complete roster must be valid."
      : response.status === 401 ? "Your session expired. Sign in again."
      : response.status === 403 ? "You do not have permission to access this scheduling record."
      : response.status === 429 ? "Too many requests. Wait a moment, then retry." : "The service could not complete this request. Please retry.", null, code);
    return result as T;
  } catch (error) {
    if (error instanceof ScheduleFailure) throw error;
    throw new ScheduleFailure(0, "Unable to connect or the request timed out. Check your connection, then retry.");
  } finally { clearTimeout(timer); }
}
/** Manila calendar date from a real instant, independent of the browser's local timezone; pure. */
export function manilaDate(instant = new Date().toISOString()): string {
  return new Date(new Date(instant).getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
}
/** Manila24-hour wall time for a stored UTC instant; pure, no locale-dependent parsing. */
export function manilaTime(instant: string): string {
  return new Date(new Date(instant).getTime() + 8 * 3_600_000).toISOString().slice(11, 16);
}
/** Display a canonical HH:mm wall time as12-hour h:mm am/pm; no device-locale dependency. */
export function clock12(value: string): string {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return "";
  const hours = Number(value.slice(0, 2)); return `${hours % 12 || 12}:${value.slice(3)} ${hours < 12 ? "am" : "pm"}`;
}
/** Format a stored UTC instant as an explicit12-hour Manila wall time; pure. */
export function formatManilaTime(instant: string): string { return clock12(manilaTime(instant)); }
/** Convert explicit1–12 hour/minute/period controls to canonical HH:mm, rejecting incomplete input. */
export function clock24(hour: string, minute: string, period: string): string {
  if (!/^(?:[1-9]|1[0-2])$/.test(hour) || !/^[0-5]\d$/.test(minute) || !["am", "pm"].includes(period)) return "";
  return `${String(Number(hour) % 12 + (period === "pm" ? 12 : 0)).padStart(2, "0")}:${minute}`;
}
/** Positive whole-minute duration from explicit Manila fields; no silent midnight/day rollover. */
export function sessionInterval(startDate: string, startTime: string, endDate: string, endTime: string): { startsAt: string; endsAt: string; minutes: number } {
  const startsAt = manilaInstant(startDate, startTime); const endsAt = manilaInstant(endDate, endTime);
  const minutes = (Date.parse(endsAt) - Date.parse(startsAt)) / 60_000;
  if (!Number.isInteger(minutes) || minutes <= 0) throw new Error("Choose an end date and time after the start.");
  return { startsAt, endsAt, minutes };
}
/** Convert explicit Manila date/time fields to canonical UTC; throws on invalid or normalized dates. */
export function manilaInstant(date: string, time: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) throw new Error("Enter a valid date and time.");
  const value = new Date(`${date}T${time}:00.000+08:00`);
  if (!Number.isFinite(value.getTime()) || manilaDate(value.toISOString()) !== date || manilaTime(value.toISOString()) !== time) throw new Error("Enter a valid Manila date and time.");
  return value.toISOString();
}
/** Inclusive Daily/Monday–Sunday Weekly calendar bounds; pure, never device-local timezone math. */
export function scheduleBounds(date: string, weekly: boolean): { from: string; to: string } {
  const start = new Date(`${date}T00:00:00Z`); if (!weekly) return { from: date, to: date };
  start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  const end = new Date(start); end.setUTCDate(end.getUTCDate() + 6);
  return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) };
}
/**
 * Format a recorded session headline without presenting private coaching as Group training.
 * @param kind Recorded training identity. @param program Recorded program or null.
 * @returns Display-only headline; pure, with no I/O, access checks or enrollment inference.
 */
export function trainingTitle(kind: string, program: string | null): string {
  return kind === "module-1-group" ? "Module 1 · Group" : kind === "module-2-group" ? "Module 2 · Group" : kind === "experienced-elite"
    ? `Elite Training · One-on-One${program ? ` · ${program}` : ""}` : `Experienced · ${program ?? "Group"}`;
}
/** Immutable action retained for explicit reconciliation/replay; never persisted or automatically retried. */
export type ScheduleAction = Readonly<{ path: string; method: "POST" | "PATCH"; body: Readonly<Record<string, unknown>>;
  title: string; summary: string; kind: "session" | "config"; targetId?: string; confirmLabel?: string;
  intent?: "revise" | "cancel"; previousSummary?: string; affectedStudents?: readonly string[]; proposedStudents?: readonly string[] }>;

/** Validate a committed receipt against the locked action before adopting its identity/version/status. Pure; no retries or mutation. */
export function schedulingReceiptMatches(action: ScheduleAction, value: unknown): boolean {
  if (!value || typeof value !== "object" || !("operationId" in value) || value.operationId !== action.body.operationId) return false;
  if (action.kind === "config") {
    if(action.path!=="availability-pair" && action.path!=="availability-pair-edit") return true;
    const row=value as Record<string,unknown>;
    if(row.kind!=="availability-pair"||!row.record||typeof row.record!=="object") return false;
    const records=row.record as Record<string,unknown>;
    const coach=records.coach as Record<string,unknown>|undefined,area=records.area as Record<string,unknown>|undefined;
    const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
    if(action.path==="availability-pair-edit" && (!coach||!area||coach.id!==action.body.coachWindowId||area.id!==action.body.areaWindowId
      ||coach.version!==Number(action.body.coachVersion)+1||area.version!==Number(action.body.areaVersion)+1))return false;
    return !!coach&&!!area&&typeof coach.id==="string"&&uuid.test(coach.id)&&typeof area.id==="string"&&uuid.test(area.id)&&coach.id!==area.id
      &&coach.coachId===action.body.coachId&&coach.areaId===null&&area.areaId===action.body.areaId&&area.coachId===null
      &&[coach,area].every(item=>Number.isSafeInteger(item.version)&&Number(item.version)>0
        &&item.startsAt===action.body.startsAt&&item.endsAt===action.body.endsAt);
  }
  const row = value as Record<string, unknown>; const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
  const expected = action.body.expectedVersion;
  const status = action.intent === "cancel" ? "Cancelled" : action.intent === "revise" || action.path.endsWith("/publish") ? "Published" : "Draft";
  return row.resource === "session" && typeof row.targetId === "string" && uuid.test(row.targetId) && (!action.targetId || row.targetId === action.targetId) &&
    typeof row.revisionId === "string" && uuid.test(row.revisionId) && typeof row.version === "number" && Number.isInteger(row.version) &&
    row.version === (typeof expected === "number" ? expected + 1 : 1) && row.status === status;
}

/** Allowlist a bounded recommendation for the exact requested Student/week; throws safe feedback for malformed replies. No side effects. */
export function parseRecommendation(value: unknown, studentId: string, weekStart: string): WeeklyScheduleRecommendation {
  const fail = (): never => { throw new ScheduleFailure(0, "The recommendation could not be verified. Review it again."); };
  const object = (row: unknown): Record<string, unknown> => row && typeof row === "object" && !Array.isArray(row) ? row as Record<string, unknown> : fail();
  const instant = (row: unknown): string => typeof row === "string" && Number.isFinite(Date.parse(row)) && new Date(row).toISOString() === row ? row : fail();
  const name = (row: unknown): string => typeof row === "string" && row.trim() === row && row.length > 0 && row.length <= 120 ? row : fail();
  const id = (row: unknown): string => typeof row === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(row) ? row.toLowerCase() : fail();
  const row = object(value);
  if (id(row.studentId) !== studentId.toLowerCase() || row.weekStart !== weekStart || ![2, 3].includes(Number(row.targetCount)) ||
    typeof row.targetCount !== "number" || !Array.isArray(row.selections) || row.selections.length !== row.targetCount ||
    row.totalScore !== row.targetCount * 2 || typeof row.computationMilliseconds !== "number" || !Number.isFinite(row.computationMilliseconds) || row.computationMilliseconds < 0) return fail();
  const selections: WeeklyScheduleRecommendation["selections"] = row.selections.map(value => {
    const item = object(value); const startsAt = instant(item.startsAt); const endsAt = instant(item.endsAt);
    if (endsAt <= startsAt || typeof item.fixed !== "boolean" || typeof item.version !== "number" || !Number.isInteger(item.version) || item.version < 1 || item.version > 2_147_483_647 ||
      !["module-1-group", "experienced-group"].includes(String(item.trainingKind)) || (item.trainingKind === "module-1-group" ? item.program !== null : !["kyorugi", "poomsae", "mixed"].includes(String(item.program)))) return fail();
    return { sessionId: id(item.sessionId), version: item.version, fixed: item.fixed, startsAt, endsAt,
      trainingKind: item.trainingKind as "module-1-group" | "experienced-group", program: item.program as "kyorugi" | "poomsae" | "mixed" | null,
      coachName: name(item.coachName), areaName: name(item.areaName) };
  });
  const week = Date.parse(`${weekStart}T00:00:00+08:00`);
  if (!Number.isFinite(week) || new Set(selections.map(item => item.sessionId)).size !== selections.length || selections.some((item, index) =>
    Date.parse(item.startsAt) < week || Date.parse(item.startsAt) >= week + 7 * 86_400_000 || selections.slice(0, index).some(other => item.startsAt < other.endsAt && other.startsAt < item.endsAt))) return fail();
  return { studentId: id(row.studentId), weekStart, targetCount: row.targetCount as 2 | 3, selections, totalScore: row.totalScore as number,
    retrievedAt: instant(row.retrievedAt), computationMilliseconds: row.computationMilliseconds };
}
