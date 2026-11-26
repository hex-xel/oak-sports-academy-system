import type { OwnScheduledSession, StudentSchedulePage } from "@oak/shared";
import { api, ApiClientError } from "./api";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function invalid(): never { throw new ApiClientError("INVALID_RESPONSE"); }
function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : invalid(); }
function id(value: unknown): string { return typeof value === "string" && uuid.test(value) ? value.toLowerCase() : invalid(); }
function instant(value: unknown): string { return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value ? value : invalid(); }
function name(value: unknown): string { return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 120 ? value : invalid(); }
/** Manila calendar date independent of device timezone; accepts an actual UTC instant. */
export function scheduleDate(value = new Date().toISOString()): string { return new Date(Date.parse(value) + 8 * 3_600_000).toISOString().slice(0, 10); }
/** Monday-first six-week calendar bounds; pure and independent of native timezone/DST. */
export function scheduleMonth(month: string): { from: string; to: string; days: string[] } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || Number(month.slice(0, 4)) < 1900 || Number(month.slice(0, 4)) > 9998) throw new ApiClientError("API_CONFIGURATION");
  const start = new Date(`${month}-01T00:00:00Z`); start.setUTCDate(1 - (start.getUTCDay() + 6) % 7);
  const days = Array.from({ length: 42 }, (_, index) => new Date(start.getTime() + index * 86_400_000).toISOString().slice(0, 10));
  return { from: days[0]!, to: days[41]!, days };
}
/** Allowlist a public own-session snapshot; extra roster/provider fields are discarded. */
export function parseOwnSession(value: unknown): OwnScheduledSession {
  const row = object(value); const startsAt = instant(row.startsAt); const endsAt = instant(row.endsAt);
  if (endsAt <= startsAt || (Date.parse(endsAt) - Date.parse(startsAt)) % 60_000 !== 0 || row.timezone !== "Asia/Manila" ||
    !["module-1-group", "module-2-group", "experienced-group", "experienced-elite"].includes(String(row.trainingKind)) ||
    ((row.trainingKind === "module-1-group" || row.trainingKind === "module-2-group") ? row.program !== null : !["kyorugi", "poomsae", "mixed"].includes(String(row.program))) ||
    typeof row.version !== "number" || !Number.isInteger(row.version) || row.version < 1 || row.version > 2_147_483_647 ||
    !["Published", "Cancelled"].includes(String(row.status)) || (row.status === "Published" ? row.cancellationReason !== null : typeof row.cancellationReason !== "string" || !row.cancellationReason.trim() || row.cancellationReason.length > 300)) return invalid();
  return { id: id(row.id), assignmentId: id(row.assignmentId), revisionId: id(row.revisionId), version: row.version,
    trainingKind: row.trainingKind as OwnScheduledSession["trainingKind"], program: row.program as OwnScheduledSession["program"],
    coachName: name(row.coachName), areaName: name(row.areaName), startsAt, endsAt, timezone: "Asia/Manila",
    status: row.status as OwnScheduledSession["status"], cancellationReason: row.cancellationReason as string | null };
}
/** Validate response ownership/range/order/continuation before account-scoped display. No persistence. */
export function parseSchedulePage(value: unknown, userId: string, month: string): StudentSchedulePage {
  const row = object(value); const range = scheduleMonth(month);
  if (id(row.studentId) !== id(userId) || row.timezone !== "Asia/Manila" || !["scheduled", "no-assignments", "not-enrolled"].includes(String(row.availability)) || !Array.isArray(row.items) || row.items.length > 50) return invalid();
  const items = row.items.map(parseOwnSession); const cursor = row.nextCursor === null ? null : id(row.nextCursor);
  if (new Set(items.map(item => item.id)).size !== items.length || new Set(items.map(item => item.assignmentId)).size !== items.length ||
    items.some((item, index) => { const day = scheduleDate(item.startsAt); const before = items[index - 1]; return day < range.from || day > range.to || !!before && (before.startsAt > item.startsAt || before.startsAt === item.startsAt && before.id >= item.id); }) ||
    (items.length > 0) !== (row.availability === "scheduled") || cursor !== null && cursor !== items.at(-1)?.assignmentId) return invalid();
  return { studentId: id(row.studentId), retrievedAt: instant(row.retrievedAt), timezone: "Asia/Manila", availability: row.availability as StudentSchedulePage["availability"], items, nextCursor: cursor };
}
/** Fetch one bounded own calendar page; only explicit refresh/load-more renews idle validity. Never retries automatically. */
export async function fetchSchedule(userId: string, month: string, cursor: string | null = null, interactive = false): Promise<StudentSchedulePage> {
  id(userId); if (cursor) id(cursor); const range = scheduleMonth(month);
  const query = `from=${range.from}&to=${range.to}&limit=50${cursor ? `&cursor=${cursor}` : ""}${interactive ? "&activity=interactive" : ""}`;
  return parseSchedulePage(await api.request(`/student/schedule?${query}`, "GET"), userId, month);
}
