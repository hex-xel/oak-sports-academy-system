import type { ScheduleChange, ScheduleChangePage } from "@oak/shared";
import { api, ApiClientError } from "./api";
import { parseOwnSession } from "./schedule-api";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function invalid(): never { throw new ApiClientError("INVALID_RESPONSE"); }
function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : invalid(); }
function id(value: unknown): string { return typeof value === "string" && uuid.test(value) ? value.toLowerCase() : invalid(); }
function instant(value: unknown): string { return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value ? value : invalid(); }
/** Validate an immutable own schedule feed, dropping private fields and rejecting inconsistent snapshots/cursors. Pure; throws safe INVALID_RESPONSE. */
export function parseScheduleChanges(value: unknown, userId: string): ScheduleChangePage {
  const page = object(value);
  if (id(page.studentId) !== id(userId) || !Array.isArray(page.items) || page.items.length > 50) return invalid();
  const items: ScheduleChange[] = page.items.map(value => {
    const row = object(value); const after = parseOwnSession(row.after); const before = row.before === null ? null : parseOwnSession(row.before);
    const sessionId = id(row.sessionId); const assignmentId = id(row.assignmentId); const revisionId = id(row.revisionId);
    if (!["Assigned", "Changed", "Cancelled"].includes(String(row.kind)) || after.id !== sessionId || after.assignmentId !== assignmentId || after.revisionId !== revisionId ||
      before && (before.id !== sessionId || before.assignmentId !== assignmentId || before.status !== "Published" || before.version >= after.version || before.revisionId === after.revisionId) ||
      (row.kind === "Assigned" ? before !== null || after.status !== "Published" : before === null) ||
      (row.kind === "Cancelled" ? after.status !== "Cancelled" : after.status !== "Published")) return invalid();
    return { id: id(row.id), sessionId, assignmentId, revisionId, kind: row.kind as ScheduleChange["kind"], before, after, createdAt: instant(row.createdAt) };
  });
  const nextCursor = page.nextCursor === null ? null : id(page.nextCursor);
  if (new Set(items.map(item => item.id)).size !== items.length || nextCursor !== null && nextCursor !== items.at(-1)?.id ||
    items.some((item, index) => { const previous = items[index - 1]; return previous && (previous.createdAt < item.createdAt || previous.createdAt === item.createdAt && previous.id <= item.id); })) return invalid();
  return { studentId: id(page.studentId), retrievedAt: instant(page.retrievedAt), items, nextCursor };
}
/** Single authenticated own-feed read with independent cursor. Only explicit refresh/more requests activity renewal; no auto-retry or persistence. */
export async function fetchScheduleChanges(userId: string, cursor: string | null = null, interactive = false): Promise<ScheduleChangePage> {
  id(userId); if (cursor !== null) id(cursor);
  return parseScheduleChanges(await api.request(`/student/schedule/changes?limit=20${cursor ? `&cursor=${cursor}` : ""}${interactive ? "&activity=interactive" : ""}`, "GET"), userId);
}
