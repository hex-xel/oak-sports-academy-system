import type { AdminModuleProgressPage, ModuleProgress, ModuleProgressReceipt, ModuleStudentPage, StudentModuleProgressPage } from "./renewals.js";
const fail = (): never => { throw new TypeError("Module progress response could not be verified."); };
const obj = (v: unknown): Record<string,unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string,unknown> : fail();
const uuid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v) ? v : fail();
const int = (v: unknown, min=1) => typeof v === "number" && Number.isInteger(v) && v>=min && v<=2147483647 ? v : fail();
const text = (v: unknown,max=300) => typeof v === "string" && v.trim().length>0 && v.length<=max ? v : fail();
const date = (v: unknown) => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString()===v ? v : fail();
const list = (v: unknown,max:number): unknown[] => Array.isArray(v) && v.length<=max ? v : fail();
const bool = (v: unknown) => typeof v === "boolean" ? v : fail();
const cursor = (v: unknown) => v===null ? null : /^[A-Za-z0-9_-]+$/.test(text(v,1024)) ? v as string : fail();
function progress(v: unknown): ModuleProgress {
 const r=obj(v);const module=r.module===1||r.module===2?r.module:fail();
 const state=r.state==="Completed"||r.state==="InProgress"?r.state:fail();const completedAt=r.completedAt===null?null:date(r.completedAt);
 if ((state==="Completed")!==(completedAt!==null)) return fail(); return {module,version:int(r.version),state,completedAt};
}
function history(v: unknown): StudentModuleProgressPage["history"][number] {
 const r=obj(v);const module=r.module===1||r.module===2?r.module:fail();const action=r.action==="COMPLETE"||r.action==="REVERSE"?r.action:fail();
 return {id:uuid(r.id),module,version:int(r.version,2),action,recordedAt:date(r.recordedAt)};
}
function ordered(rows: readonly {id:string;recordedAt:string}[], retrievedAt:string) {
 if(new Set(rows.map(r=>r.id)).size!==rows.length || rows.some((r,i)=>r.recordedAt>retrievedAt || i>0 && `${rows[i-1]!.recordedAt}/${rows[i-1]!.id}`<=`${r.recordedAt}/${r.id}`)) fail();
}
/** Decode bounded own public module/history fields for a captured account; rejects foreign/malformed data and discards private extras. Pure; throws TypeError. */
export function parseOwnModuleProgress(value: unknown, studentId:string): StudentModuleProgressPage {
 const r=obj(value);if(uuid(r.studentId)!==uuid(studentId)) return fail();const modules=list(r.modules,2).map(progress);
 if(modules.length!==0 && (modules.length!==2 || modules[0]?.module!==1 || modules[1]?.module!==2 || modules[1]?.state==="Completed" && modules[0]?.state!=="Completed")) return fail();
 const retrievedAt=date(r.retrievedAt);const rows=list(r.history,50).map(history);ordered(rows,retrievedAt);const nextCursor=r.nextCursor===null?null:uuid(r.nextCursor);
 if(nextCursor && nextCursor!==rows.at(-1)?.id || modules.length===0 && rows.length!==0) return fail();
 return {studentId:uuid(r.studentId),retrievedAt,modules,history:rows,nextCursor};
}
/** Decode a paid-Student selector page, rejecting duplicate/out-of-order identities. Pure; throws TypeError; no caching. */
export function parseModuleStudents(value:unknown):ModuleStudentPage {
 const r=obj(value);const items=list(r.items,50).map(v=>{const row=obj(v);return {studentId:uuid(row.studentId),studentName:text(row.studentName)};});
 if(items.some((row,i)=>i>0 && items[i-1]!.studentId>=row.studentId)) return fail();
 const nextCursor=cursor(r.nextCursor);if(nextCursor && !items.length) return fail();return {items,nextCursor};
}
/** Curate selected Admin progress and private history, bound to the requested Student. Pure; throws TypeError; no persistence. */
export function parseAdminModuleProgress(value:unknown,studentId:string):AdminModuleProgressPage {
 const r=obj(value);if(uuid(r.studentId)!==uuid(studentId))return fail();const modules=list(r.modules,2).map(v=>{const row=obj(v);const p=progress(row);
 const hasPaidTraining=bool(row.hasPaidTraining),canComplete=bool(row.canComplete),canReverse=bool(row.canReverse);
 if(canComplete && (!hasPaidTraining||p.state!=="InProgress") || canReverse&&p.state!=="Completed")return fail();return {...p,hasPaidTraining,canComplete,canReverse};});
 if(modules.length!==2||modules[0]?.module!==1||modules[1]?.module!==2||modules[1]?.state==="Completed"&&modules[0]?.state!=="Completed")return fail();
 const retrievedAt=date(r.retrievedAt);const rows=list(r.history,50).map(v=>{const row=obj(v);return {...history(row),operationId:uuid(row.operationId),note:text(row.note)};});ordered(rows,retrievedAt);
 const nextCursor=cursor(r.nextCursor);if(nextCursor&&!rows.length)return fail();
 return {studentId:uuid(r.studentId),enrollmentId:uuid(r.enrollmentId),retrievedAt,modules,history:rows,nextCursor};
}
/** Decode an immutable original receipt; caller must also compare its reviewed intent. Pure; throws TypeError; strips extras. */
export function parseModuleReceipt(value:unknown):ModuleProgressReceipt {
 const r=obj(value);const p=progress(r.progress),recordedAt=date(r.recordedAt);
 if(p.version<2||p.state==="Completed"&&p.completedAt!==recordedAt)return fail();
 return {operationId:uuid(r.operationId),studentId:uuid(r.studentId),progressId:uuid(r.progressId),revisionId:uuid(r.revisionId),progress:p,recordedAt};
}
