import type {AdminModule3ChecklistContext,ModuleChecklistReceipt,RecordModule3ChecklistRequest} from "@shared/module-evaluations";
import {parseModuleChecklistReceipt} from "../../../../../../packages/shared/src/module-checklist-view";
import {adminFetch} from "../../../lib/admin-fetch";
import {createModuleClient,ModuleFailure} from "./module-client";
/** Original confirmed appointment-bound intent; Admin identity is independently verified. */
export type Module3ChecklistIntent=Readonly<{studentId:string;body:RecordModule3ChecklistRequest}>;
/** Fixed private cookie-backed editor operations. */
export type Module3ChecklistClient={identity:()=>Promise<string>;read:(studentId:string,interactive?:boolean)=>Promise<AdminModule3ChecklistContext>;
 save:(intent:Module3ChecklistIntent)=>Promise<ModuleChecklistReceipt>;operation:(intent:Module3ChecklistIntent)=>Promise<ModuleChecklistReceipt|null>};
const invalid=():never=>{throw new ModuleFailure(502,"Could not verify the evaluation response. Reload or check the original operation.");};
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==="object"&&!Array.isArray(value) ? value as Record<string,unknown> : invalid();
const id=(value:unknown)=>typeof value==="string"&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value) ? value : invalid();
const integer=(value:unknown,min=0)=>typeof value==="number"&&Number.isInteger(value)&&value>=min&&value<=2147483647 ? value : invalid();
const instant=(value:unknown)=>typeof value==="string"&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value ? value : invalid();
/** Curate own selected-Student elapsed booking hints; throws safe contract failure. Pure; grants no eligibility. */
export function parseModule3ChecklistContext(value:unknown,studentId:string):AdminModule3ChecklistContext{
 const row=object(value);if(id(row.studentId)!==id(studentId)||typeof row.canRecord!=="boolean"||typeof row.hasMore!=="boolean"||!Array.isArray(row.appointments)||row.appointments.length>20)invalid();
 const retrievedAt=instant(row.retrievedAt),version=integer(row.version);
 const appointments=(row.appointments as unknown[]).map(value=>{const item=object(value);return {id:id(item.id),version:integer(item.version,1),startsAt:instant(item.startsAt),endsAt:instant(item.endsAt)};});
 if(new Set(appointments.map(item=>item.id)).size!==appointments.length||appointments.some((item,index)=>item.startsAt>=item.endsAt||item.endsAt>retrievedAt
  ||index>0&&`${appointments[index-1]!.endsAt}/${appointments[index-1]!.id}`<=`${item.endsAt}/${item.id}`)||row.canRecord&&(!appointments.length||version===2147483647))invalid();
 return {studentId:id(row.studentId),version,canRecord:row.canRecord as boolean,hasMore:row.hasMore as boolean,retrievedAt,appointments};
}
/** Verify original actor-scoped receipt identity and expected attempt; throws safe contract failure. Pure. */
export function matchModule3ChecklistReceipt(raw:unknown,intent:Module3ChecklistIntent):ModuleChecklistReceipt{
 try{const receipt=parseModuleChecklistReceipt(raw);if(receipt.studentId!==intent.studentId||receipt.module!==3||receipt.operationId!==intent.body.operationId||receipt.attempt!==intent.body.expectedVersion+1) return invalid();return receipt;}catch{return invalid();}
}
/** Build fixed same-origin reads/saves/recovery. No persistence, automatic retry or arbitrary upstream. */
export function createModule3ChecklistClient():Module3ChecklistClient{
 async function request(path:string,body?:unknown):Promise<unknown>{
  const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),15000);
  try{const response=await adminFetch(path,{method:body===undefined ? "GET" : "POST",credentials:"same-origin",cache:"no-store",signal:abort.signal,
   ...(body===undefined ? {} : {headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})});
   if(!response.ok){const wait=response.headers.get("retry-after");throw new ModuleFailure(response.status,
    response.status===401||response.status===403 ? "Admin access changed. Reload your session." : response.status===409 ? "The appointment or evaluation changed. Reload before reviewing again."
    : response.status===429 ? "Too many requests. Wait before retrying." : "Could not confirm the response. Reload or check the original operation.",wait&&/^\d{1,5}$/.test(wait) ? Math.min(86400,Number(wait)) : 60);}
   return await response.json() as unknown;
  }catch(error){if(error instanceof ModuleFailure)throw error;throw new ModuleFailure(0,"Connection or response unavailable. Retry loading or check the original save.");}finally{clearTimeout(timer);}
 }
 return {identity:createModuleClient().identity,
  async read(student,interactive=false){return parseModule3ChecklistContext(await request(`/api/admin/training/students/${id(student)}/module-3-results?activity=${interactive ? "interactive" : "background"}`),student);},
  async save(intent){return matchModule3ChecklistReceipt(await request(`/api/admin/training/students/${id(intent.studentId)}/module-3-results`,intent.body),intent);},
  async operation(intent){const row=object(await request(`/api/admin/training/module-result-operations/${id(intent.body.operationId)}`));
   if(row.found===false&&row.receipt===undefined)return null;if(row.found===true)return matchModule3ChecklistReceipt(row.receipt,intent);return invalid();},
 };
}
