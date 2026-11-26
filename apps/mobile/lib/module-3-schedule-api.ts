import { api, ApiClientError } from "./api";
import { scheduleMonth } from "./schedule-api";

/** Own evaluation projection; excludes peer rosters and application/resource identifiers. */
export type OwnEvaluation = Readonly<{ id: string; version: number; status: "PUBLISHED" | "CANCELLED";
  startsAt: string; endsAt: string; coachName: string; areaName: string; membership: "ACTIVE" | "RELEASED"; cancellationReason: string | null }>;
/** Bounded account-owned evaluation calendar result. */
export type EvaluationPage = Readonly<{ studentId: string; items: readonly OwnEvaluation[]; nextCursor: string | null }>;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function invalid(): never { throw new ApiClientError("INVALID_RESPONSE"); }
function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : invalid(); }
function id(value: unknown): string { return typeof value === "string" && uuid.test(value) ? value.toLowerCase() : invalid(); }
function instant(value: unknown): string { return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value ? value : invalid(); }
function name(value: unknown): string { return typeof value === "string" && value.trim().length > 0 && value.length <= 120 ? value : invalid(); }
/** Convert the approved 42-day calendar grid to an exclusive UTC interval at Manila midnight. Pure. */
export function evaluationRange(month: string): { from: string; to: string } {
  const grid = scheduleMonth(month); const from = new Date(`${grid.from}T00:00:00+08:00`).toISOString();
  return { from, to: new Date(Date.parse(from) + 42 * 86_400_000).toISOString() };
}
/** Verify owner, visibility, interval and UUID keyset; reject peer rosters and discard all other private extras. */
export function parseEvaluationPage(value: unknown, userId: string, month: string): EvaluationPage {
  const row = object(value); const range = evaluationRange(month);
  if (id(row.studentId) !== id(userId) || !Array.isArray(row.items) || row.items.length > 20) return invalid();
  const items = row.items.map(value => {
    const item = object(value); const startsAt = instant(item.startsAt); const endsAt = instant(item.endsAt);
    if (!["PUBLISHED", "CANCELLED"].includes(String(item.status)) || !["ACTIVE", "RELEASED"].includes(String(item.membership)) || item.roster !== null ||
      startsAt < range.from || startsAt >= range.to || endsAt <= startsAt || (Date.parse(endsAt) - Date.parse(startsAt)) % 60_000 !== 0 ||
      typeof item.version !== "number" || !Number.isInteger(item.version) || item.version < 1 || item.version > 2_147_483_647 ||
      (item.status === "PUBLISHED" ? item.cancellationReason !== null : typeof item.cancellationReason !== "string" || !item.cancellationReason.trim() || item.cancellationReason.length > 300)) return invalid();
    return { id: id(item.id), version: item.version, startsAt, endsAt, status: item.status as OwnEvaluation["status"],
      membership: item.membership as OwnEvaluation["membership"], coachName: name(item.coachName), areaName: name(item.areaName), cancellationReason: item.cancellationReason as string | null };
  });
  const cursor = row.nextCursor === null ? null : id(row.nextCursor);
  if (items.some((item, index) => index > 0 && items[index - 1]!.id >= item.id) || (cursor !== null && cursor !== items.at(-1)?.id)) return invalid();
  return { studentId: id(row.studentId), items, nextCursor: cursor };
}
/** Fetch a bounded own evaluation page; explicit refresh/paging alone renews interactive idle validity. No automatic retry. */
export async function fetchEvaluations(userId: string, month: string, cursor: string | null = null, interactive = false): Promise<EvaluationPage> {
  id(userId); if (cursor) id(cursor); const range = evaluationRange(month);
  const query = `from=${range.from}&to=${range.to}&limit=20${cursor ? `&cursor=${cursor}` : ""}${interactive ? "&activity=interactive" : ""}`;
  return parseEvaluationPage(await api.request(`/student/module-3/schedule?${query}`, "GET"), userId, month);
}
