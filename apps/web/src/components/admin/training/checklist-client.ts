import type {AdminModuleChecklistPage,ModuleChecklistReceipt,RecordModuleChecklistRequest} from "@shared/module-evaluations";
import {parseAdminModuleChecklists,parseModuleChecklistReceipt} from "../../../../../../packages/shared/src/module-checklist-view";
import {adminFetch} from "../../../lib/admin-fetch";
import {createModuleClient,ModuleFailure} from "./module-client";
/** Frozen browser intent; the verified Admin identity remains client context and is never submitted as authority. */
export type ChecklistIntent=Readonly<{studentId:string;body:RecordModuleChecklistRequest&Readonly<{module:1|2}>}>;
/** Fixed cookie-backed Admin result operations; no arbitrary upstream, persistent private data or automatic retries. */
export type ChecklistClient={identity:()=>Promise<string>;read:(studentId:string,cursor?:string|null,interactive?:boolean)=>Promise<AdminModuleChecklistPage>;
 save:(intent:ChecklistIntent)=>Promise<ModuleChecklistReceipt>;operation:(intent:ChecklistIntent)=>Promise<ModuleChecklistReceipt|null>};
const id=(value:string)=>/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value) ? value : (()=>{throw new ModuleFailure(400,"Invalid record identifier.");})();

/** Verify all original target/version/operation fields before acknowledging a save; throws safe integrity failure. Pure. */
export function matchChecklistReceipt(value:unknown,intent:ChecklistIntent):ModuleChecklistReceipt{
 try{
  const receipt=parseModuleChecklistReceipt(value);
  if(receipt.operationId!==intent.body.operationId||receipt.studentId!==intent.studentId||receipt.module!==intent.body.module||receipt.attempt!==intent.body.expectedVersion+1) throw new TypeError();
  return receipt;
 }catch{throw new ModuleFailure(502,"The original evaluation result could not be verified. Check its operation before another change.");}
}

/** Build bounded same-origin reads/confirmed writes and original-operation recovery; safe errors, no mutation retries. */
export function createChecklistClient():ChecklistClient{
 const identity=createModuleClient().identity;
 async function request(path:string,body?:unknown):Promise<unknown>{
  const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),15000);
  try{
   const response=await adminFetch(path,{method:body===undefined ? "GET" : "POST",credentials:"same-origin",cache:"no-store",signal:abort.signal,
    ...(body===undefined ? {} : {headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})});
   if(!response.ok){const raw=response.headers.get("retry-after"),retry=raw&&/^\d{1,5}$/.test(raw) ? Math.min(86400,Number(raw)) : 60;
    throw new ModuleFailure(response.status,response.status===401||response.status===403 ? "Admin access changed. Reload your session."
     : response.status===409 ? "Attendance or the evaluation attempt changed. Reload this Student before reviewing again."
     : response.status===429 ? "Too many requests. Wait before retrying."
     : response.status===400 ? "Check the evaluation fields and reload current eligibility."
     : "The save result is uncertain. Check the original operation before another change.",retry);}
   return await response.json() as unknown;
  }catch(error){if(error instanceof ModuleFailure) throw error;throw new ModuleFailure(0,"Could not connect or verify the response. Retry loading or check the original save operation.");}
  finally{clearTimeout(timer);}
 }
 return {identity,
  async read(student,cursor=null,interactive=false){
   const query=new URLSearchParams({limit:"20",activity:interactive ? "interactive" : "background"});if(cursor) query.set("cursor",id(cursor));
   return parseAdminModuleChecklists(await request(`/api/admin/training/students/${id(student)}/module-results?${query}`),student);
  },
  async save(intent){return matchChecklistReceipt(await request(`/api/admin/training/students/${id(intent.studentId)}/module-results`,intent.body),intent);},
  async operation(intent){const raw=await request(`/api/admin/training/module-result-operations/${id(intent.body.operationId)}`);
   if(raw&&typeof raw==="object"&&"found" in raw){
    if(raw.found===false&&!("receipt" in raw)) return null;
    if(raw.found===true&&"receipt" in raw) return matchChecklistReceipt(raw.receipt,intent);
   }
   throw new ModuleFailure(502,"The original evaluation operation could not be verified.");
  },
 };
}
