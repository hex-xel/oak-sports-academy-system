import {moduleEvaluationGuidance,type AdminModuleChecklistPage,type AdminModuleChecklistAvailability,type OwnModuleChecklistResult,type ModuleChecklistReceipt} from "@oak/shared/module-evaluations";
const fail=():never=>{throw new TypeError("Module evaluation response could not be verified.");};
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==="object"&&!Array.isArray(value) ? value as Record<string,unknown> : fail();
const id=(value:unknown)=>typeof value==="string"&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value) ? value : fail();
const integer=(value:unknown,min=0,max=2147483647)=>typeof value==="number"&&Number.isSafeInteger(value)&&value>=min&&value<=max ? value : fail();
const text=(value:unknown,max:number)=>typeof value==="string"&&value.length>0&&value.length<=max ? value : fail();
const instant=(value:unknown)=>typeof value==="string"&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value ? value : fail();
const bool=(value:unknown)=>typeof value==="boolean" ? value : fail();
const list=(value:unknown,max:number):unknown[]=>Array.isArray(value)&&value.length<=max ? value : fail();
function result(value:unknown):OwnModuleChecklistResult{
 const row=object(value),module=row.module===1||row.module===2||row.module===3 ? row.module : fail();
 const decision=row.result==="Passed"||row.result==="Needs improvement" ? row.result : fail();
 const checklist=list(row.checklist,30).map(item=>{const criterion=object(item);return {id:text(criterion.id,40),label:text(criterion.label,200)};});
 const demonstratedCriterionIds=list(row.demonstratedCriterionIds,30).map(item=>text(item,40));
 const ids=new Set(checklist.map(item=>item.id));
 if(!checklist.length||ids.size!==checklist.length||new Set(demonstratedCriterionIds).size!==demonstratedCriterionIds.length||demonstratedCriterionIds.some(item=>!ids.has(item))) fail();
 const guidance=moduleEvaluationGuidance(module,decision),received=object(row.guidance);
 for(const key of ["recommendation","proceedTo","repeatModule","recommendedAction"] as const) if(received[key]!==guidance[key]) fail();
 return {id:id(row.id),module,attempt:integer(row.attempt,1),checklistVersion:text(row.checklistVersion,80),checklist,demonstratedCriterionIds,
  result:decision,remarks:row.remarks===null ? null : text(row.remarks,1000),recordedAt:instant(row.recordedAt),guidance};
}

/**
 * Decode selected-Student Admin editor hints and frozen result history, stripping unrelated authority.
 * @param value Untrusted API page. @param studentId Captured selected Student UUID.
 * @returns Curated coherent hints/history. @throws TypeError on foreign, malformed or inconsistent data. Pure; no state changes.
 */
export function parseAdminModuleChecklists(value:unknown,studentId:string):AdminModuleChecklistPage{
 const row=object(value);if(id(row.studentId)!==id(studentId)) fail();
 const eligibleStudent=bool(row.eligibleStudent),retrievedAt=instant(row.retrievedAt);
 const modules=list(row.modules,2).map((value):AdminModuleChecklistAvailability=>{const item=object(value),module=item.module===1||item.module===2 ? item.module : fail();
  const version=integer(item.version),qualifyingPresentSessions=integer(item.qualifyingPresentSessions,0,10),canRecord=bool(item.canRecord);
  if(canRecord!==(eligibleStudent&&qualifyingPresentSessions===10&&version<2147483647)) fail();
  return {module,version,qualifyingPresentSessions,canRecord};});
 if(modules.length!==2||modules[0]?.module!==1||modules[1]?.module!==2) fail();
 const items=list(row.items,50).map(result),nextCursor=row.nextCursor===null ? null : id(row.nextCursor);
 if(new Set(items.map(item=>item.id)).size!==items.length||items.some((item,index)=>item.recordedAt>retrievedAt||index>0&&`${items[index-1]!.recordedAt}/${items[index-1]!.id}`<=`${item.recordedAt}/${item.id}`)
  ||nextCursor!==null&&nextCursor!==items.at(-1)?.id) fail();
 return {studentId:id(row.studentId),retrievedAt,eligibleStudent,modules,items,nextCursor};
}

/** Curate the immutable safe operation receipt; throws TypeError on malformed values. No mutation/replay occurs. */
export function parseModuleChecklistReceipt(value:unknown):ModuleChecklistReceipt{
 const row=object(value),module=row.module===1||row.module===2||row.module===3 ? row.module : fail();
 return {operationId:id(row.operationId),studentId:id(row.studentId),module,attemptId:id(row.attemptId),attempt:integer(row.attempt,1)};
}
