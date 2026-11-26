import {moduleEvaluationGuidance,type OwnModuleChecklistPage,type OwnModuleChecklistResult,type EvaluationModule} from "@oak/shared";
import {api,ApiClientError} from "./api";
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function invalid():never{throw new ApiClientError("INVALID_RESPONSE");}
function object(value:unknown):Record<string,unknown>{return value&&typeof value==="object"&&!Array.isArray(value) ? value as Record<string,unknown> : invalid();}
function id(value:unknown):string{return typeof value==="string"&&uuid.test(value) ? value.toLowerCase() : invalid();}
function text(value:unknown,max:number):string{return typeof value==="string"&&value.length>0&&value.length<=max ? value : invalid();}
function instant(value:unknown):string{return typeof value==="string"&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value ? value : invalid();}
function result(raw:unknown):OwnModuleChecklistResult{
  const row=object(raw);
  if(![1,2,3].includes(Number(row.module))||typeof row.module!=="number"||!Number.isSafeInteger(row.attempt)||Number(row.attempt)<1
    ||Number(row.attempt)>2147483647||!Array.isArray(row.checklist)||row.checklist.length<1||row.checklist.length>30
    ||!Array.isArray(row.demonstratedCriterionIds)||row.demonstratedCriterionIds.length>30
    ||(row.result!=="Passed"&&row.result!=="Needs improvement")) invalid();
  const module=row.module as EvaluationModule;
  const checklist=(row.checklist as unknown[]).map(value=>{const item=object(value);return {id:text(item.id,40),label:text(item.label,200)};});
  const demonstratedCriterionIds=(row.demonstratedCriterionIds as unknown[]).map(value=>text(value,40));
  const ids=new Set(checklist.map(item=>item.id));
  if(ids.size!==checklist.length||new Set(demonstratedCriterionIds).size!==demonstratedCriterionIds.length||demonstratedCriterionIds.some(value=>!ids.has(value))) invalid();
  const guidance=moduleEvaluationGuidance(module,row.result as "Passed"|"Needs improvement"),received=object(row.guidance);
  for(const key of ["recommendation","proceedTo","repeatModule","recommendedAction"] as const) if(received[key]!==guidance[key]) invalid();
  return {id:id(row.id),module,attempt:Number(row.attempt),checklistVersion:text(row.checklistVersion,80),checklist,demonstratedCriterionIds,
    result:row.result as "Passed"|"Needs improvement",remarks:row.remarks===null ? null : text(row.remarks,1000),recordedAt:instant(row.recordedAt),guidance};
}

/**
 * Validate and curate own frozen results without interpreting demonstrated count as a pass threshold.
 * @param raw Untrusted API page. @param studentId Current verified account identity.
 * @returns Only safe checklist/result/remarks/guidance fields and a coherent own cursor.
 * @throws INVALID_RESPONSE for malformed/foreign/duplicate/unordered results. No state or storage effects.
 */
export function parseModuleChecklists(raw:unknown,studentId:string):OwnModuleChecklistPage{
  const row=object(raw),student=id(row.studentId),retrievedAt=instant(row.retrievedAt);
  if(student!==id(studentId)||!Array.isArray(row.items)||row.items.length>50) invalid();
  const items=(row.items as unknown[]).map(result),nextCursor=row.nextCursor===null ? null : id(row.nextCursor);
  const key=(item:OwnModuleChecklistResult)=>`${item.recordedAt}/${item.id}`;
  if(new Set(items.map(item=>item.id)).size!==items.length||items.some((item,index)=>item.recordedAt>retrievedAt||index>0&&key(items[index-1]!)<=key(item))
    ||nextCursor!==null&&nextCursor!==items.at(-1)?.id) invalid();
  return {studentId:student,retrievedAt,items,nextCursor};
}

/**
 * Fetch the fixed own-results endpoint, optionally continuing its private feed.
 * @param studentId Validation identity only. @param isCurrent Account-generation guard.
 * @param interactive Explicit user refresh/pagination rather than idle-renewing background load.
 * @param cursor Last own result ID. @returns Validated immutable result page.
 * @throws Safe transport/session/response errors; no automatic retry, acknowledgement or persistence.
 */
export async function fetchModuleChecklists(studentId:string,isCurrent?:()=>boolean,interactive=false,cursor?:string):Promise<OwnModuleChecklistPage>{
  const path=`/student/training/module-results?limit=20&activity=${interactive ? "interactive" : "background"}${cursor ? `&cursor=${encodeURIComponent(id(cursor))}` : ""}`;
  return parseModuleChecklists(await api.request(path,"GET",undefined,true,undefined,false,isCurrent),studentId);
}
