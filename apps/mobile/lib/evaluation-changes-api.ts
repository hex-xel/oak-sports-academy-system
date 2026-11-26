import { api, ApiClientError } from "./api";
/** Immutable own evaluation snapshot with no peer/resource/application identifiers. */
export type EvaluationSnapshot = Readonly<{ startsAt: string; endsAt: string; coachName: string; areaName: string; status: "PUBLISHED" | "CANCELLED"; version: number }>;
/** One recorded own booking event; Removed preserves the previous assignment without implying cancellation for classmates. */
export type EvaluationChange = Readonly<{ id: string; sessionId: string; kind: "Assigned" | "Changed" | "Removed" | "Cancelled";
  before: EvaluationSnapshot | null; after: EvaluationSnapshot; reason: string | null; createdAt: string }>;
/** Private keyset notification page. */
export type EvaluationChangePage = Readonly<{ studentId: string; items: readonly EvaluationChange[]; nextCursor: string | null }>;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function invalid(): never { throw new ApiClientError("INVALID_RESPONSE"); }
function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : invalid(); }
function id(value: unknown): string { return typeof value === "string" && uuid.test(value) ? value.toLowerCase() : invalid(); }
function instant(value: unknown): string { return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value ? value : invalid(); }
function name(value: unknown): string { return typeof value === "string" && value.trim().length > 0 && value.length <= 120 ? value : invalid(); }
function snapshot(value: unknown): EvaluationSnapshot {
  const row=object(value); const startsAt=instant(row.startsAt), endsAt=instant(row.endsAt);
  if (endsAt<=startsAt || (Date.parse(endsAt)-Date.parse(startsAt))%60_000!==0 || !["PUBLISHED","CANCELLED"].includes(String(row.status)) ||
    typeof row.version!=="number" || !Number.isInteger(row.version) || row.version<1 || row.version>2_147_483_647) return invalid();
  return {startsAt,endsAt,coachName:name(row.coachName),areaName:name(row.areaName),status:row.status as EvaluationSnapshot["status"],version:row.version};
}
/** Verify owner, immutable transition and newest-first cursor order before displaying notices; discard private extras. */
export function parseEvaluationChanges(value: unknown,userId: string): EvaluationChangePage {
  const row=object(value); if (id(row.studentId)!==id(userId) || !Array.isArray(row.items) || row.items.length>20) return invalid();
  const items: EvaluationChange[]=row.items.map(value => {
    const item=object(value); const before=item.before===null ? null : snapshot(item.before); const after=snapshot(item.after);
    if (!["Assigned","Changed","Removed","Cancelled"].includes(String(item.kind)) || (item.kind==="Assigned" ? before!==null : before===null) ||
      (before && (before.status!=="PUBLISHED" || before.version>=after.version)) ||
      (item.kind==="Cancelled" ? after.status!=="CANCELLED" : after.status!=="PUBLISHED") ||
      (item.reason!==null && (typeof item.reason!=="string" || !item.reason.trim() || item.reason.length>300)) ||
      (item.kind!=="Assigned" && item.reason===null)) return invalid();
    return {id:id(item.id),sessionId:id(item.sessionId),kind:item.kind as EvaluationChange["kind"],before,after,reason:item.reason as string|null,createdAt:instant(item.createdAt)};
  });
  const nextCursor=row.nextCursor===null ? null : id(row.nextCursor);
  if (new Set(items.map(item=>item.id)).size!==items.length || (nextCursor!==null && nextCursor!==items.at(-1)?.id) ||
    items.some((item,index)=>{const previous=items[index-1]; return previous && (previous.createdAt<item.createdAt || (previous.createdAt===item.createdAt && previous.id<=item.id));})) return invalid();
  return {studentId:id(row.studentId),items,nextCursor};
}
/** Fetch one own event page. Explicit foreground actions alone renew interactive idle validity; no retries or persistence. */
export async function fetchEvaluationChanges(userId: string,cursor: string|null=null,interactive=false): Promise<EvaluationChangePage> {
  id(userId); if(cursor) id(cursor);
  return parseEvaluationChanges(await api.request(`/student/module-3/schedule/changes?limit=20${cursor ? `&cursor=${cursor}` : ""}${interactive ? "&activity=interactive" : ""}`,"GET"),userId);
}
