import { adminFetch } from "../../../lib/admin-fetch";
import type { AdminModuleProgressPage, ModuleProgressReceipt, ModuleStudentPage, CompleteModuleRequest, ReverseModuleCompletionRequest } from "@shared/renewals";
import { parseAdminModuleProgress,parseModuleReceipt,parseModuleStudents } from "../../../../../../packages/shared/src/module-progress-view";
/** Safe module transport failure. Zero/5xx means a write may have committed; retryAfter is bounded seconds. */
export class ModuleFailure extends Error {constructor(readonly status:number,message:string,readonly retryAfter=0){super(message);}}
/** Original actor intent; selected Student/module/version/note remain frozen until reconciled. */
export type ModuleIntent=Readonly<{studentId:string;module:1|2;action:"COMPLETE"|"REVERSE";input:CompleteModuleRequest|ReverseModuleCompletionRequest}>;
/** Fixed transport seam for account-local module state and native-free tests. */
export type ModuleClient={identity():Promise<string>;list(search:string,cursor:string|null,interactive:boolean):Promise<ModuleStudentPage>;
 read(id:string,cursor?:string|null,interactive?:boolean):Promise<AdminModuleProgressPage>;save(intent:ModuleIntent):Promise<ModuleProgressReceipt>;operation(intent:ModuleIntent):Promise<ModuleProgressReceipt|null>};
const id=(value:string)=>{if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value))throw new ModuleFailure(400,"Invalid record identifier.");return value;};
/** Verify the original receipt against frozen target/version/action; throws safe integrity failure. No writes. */
export function matchModuleReceipt(value:unknown,intent:ModuleIntent):ModuleProgressReceipt{
 const r=parseModuleReceipt(value);
 if(r.studentId!==intent.studentId||r.operationId!==intent.input.operationId||r.progress.module!==intent.module||r.progress.version!==intent.input.expectedVersion+1||r.progress.state!==(intent.action==="COMPLETE"?"Completed":"InProgress"))throw new ModuleFailure(502,"Original result could not be verified.");return r;
}
/** Cookie-backed fixed module BFF adapter; validates DTOs, bounds timeout/errors and never retries/persists. */
export function createModuleClient():ModuleClient{
 async function request(path:string,input?:unknown):Promise<unknown>{
  const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),15000);
  try{const response=await adminFetch(path,{method:input===undefined?"GET":"POST",credentials:"same-origin",cache:"no-store",signal:controller.signal,
    ...(input===undefined?{}:{headers:{"Content-Type":"application/json"},body:JSON.stringify(input)})});
   if(!response.ok){const wait=response.headers.get("retry-after");const seconds=wait&&/^\d{1,5}$/.test(wait)?Math.min(Number(wait),86400):60;
    throw new ModuleFailure(response.status,response.status===401?"Your session ended. Sign in again.":response.status===403?"Admin access changed. Reload your session.":response.status===409?"Progress or payment dependencies changed. Reload this Student before confirming again.":response.status===429?"Too many requests. Wait for the countdown, then retry.":response.status===400?"Check your note and reload the current record.":"Could not confirm the result. Check the original operation before another change.",seconds);}
   return await response.json() as unknown;
  }catch(error){if(error instanceof ModuleFailure)throw error;throw new ModuleFailure(0,"Could not connect or verify the response. Check your connection, then retry.");}finally{clearTimeout(timer);}
 }
 return {
 async identity(){const r=await request("/api/auth/admin/session") as {user?:{id?:unknown;role?:unknown;status?:unknown}};
  if(r?.user?.role!=="ADMIN"||r.user.status!=="ACTIVE"||typeof r.user.id!=="string")throw new ModuleFailure(403,"Admin access changed.");return id(r.user.id);},
 async list(search,cursor,interactive){const q=new URLSearchParams({limit:"20",activity:interactive?"interactive":"background"});if(search.trim())q.set("search",search.trim());if(cursor)q.set("cursor",cursor);return parseModuleStudents(await request(`/api/admin/training/students?${q}`));},
 async read(student,cursor=null,interactive=false){const q=new URLSearchParams({limit:"20",activity:interactive?"interactive":"background"});if(cursor)q.set("cursor",cursor);return parseAdminModuleProgress(await request(`/api/admin/training/students/${id(student)}/progress?${q}`),student);},
 async save(intent){return matchModuleReceipt(await request(`/api/admin/training/students/${id(intent.studentId)}/modules/${intent.module}/${intent.action==="COMPLETE"?"completion":"correction"}`,intent.input),intent);},
 async operation(intent){const r=await request(`/api/admin/training/module-operations/${id(intent.input.operationId)}`) as {found?:unknown;receipt?:unknown};
  if(r?.found===false&&r.receipt===undefined)return null;if(r?.found!==true)throw new ModuleFailure(502,"Original result could not be verified.");return matchModuleReceipt(r.receipt,intent);},
 };
}
