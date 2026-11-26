import type {OwnModuleNextStep,ModuleNextStepReceipt,ChooseModuleNextStepRequest} from "@oak/shared";
import {api,ApiClientError} from "./api";
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function invalid():never{throw new ApiClientError("INVALID_RESPONSE");}
const object=(value:unknown):Record<string,unknown>=>value&&typeof value==="object"&&!Array.isArray(value) ? value as Record<string,unknown> : invalid();
const id=(value:unknown)=>typeof value==="string"&&uuid.test(value) ? value.toLowerCase() : invalid();
const version=(value:unknown,min=0)=>typeof value==="number"&&Number.isSafeInteger(value)&&value>=min&&value<=2147483647 ? value : invalid();
const instant=(value:unknown)=>typeof value==="string"&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value ? value : invalid();

/** Curate one immutable own choice receipt, binding Student/result identities; throws safe INVALID_RESPONSE. Pure. */
export function parseModuleNextStepReceipt(raw:unknown,studentId:string,attemptId:string):ModuleNextStepReceipt{
 const row=object(raw);if(id(row.studentId)!==id(studentId)||id(row.attemptId)!==id(attemptId)||(row.choice!=="proceed"&&row.choice!=="repeat")) invalid();
 return {studentId:id(row.studentId),attemptId:id(row.attemptId),operationId:id(row.operationId),choice:row.choice as "proceed"|"repeat",version:version(row.version,1),recordedAt:instant(row.recordedAt)};
}
/** Validate the current own preference/version and availability, excluding arbitrary server authority. Pure; throws INVALID_RESPONSE. */
export function parseOwnModuleNextStep(raw:unknown,studentId:string,attemptId:string):OwnModuleNextStep{
 const row=object(raw);if(id(row.studentId)!==id(studentId)||id(row.attemptId)!==id(attemptId)||typeof row.canChoose!=="boolean") invalid();
 const currentVersion=version(row.version),choice=row.choice===null ? null : parseModuleNextStepReceipt(row.choice,studentId,attemptId);
 if((choice===null ? currentVersion!==0 : choice.version!==currentVersion)||row.canChoose===true&&currentVersion===2147483647) invalid();
 return {studentId:id(row.studentId),attemptId:id(row.attemptId),canChoose:row.canChoose as boolean,version:currentVersion,choice};
}
/** Verify the original confirmed intent before acknowledging a choice save or recovery. Pure; throws INVALID_RESPONSE. */
export function matchModuleNextStep(raw:unknown,studentId:string,attemptId:string,intent:ChooseModuleNextStepRequest):ModuleNextStepReceipt{
 const receipt=parseModuleNextStepReceipt(raw,studentId,attemptId);
 if(receipt.operationId!==intent.operationId||receipt.choice!==intent.choice||receipt.version!==intent.expectedVersion+1) invalid();return receipt;
}

/**
 * Build fixed own read/save/recovery requests; no automatic retries or persisted choice content.
 * @param client Authenticated guarded transport or test dependency.
 * @returns Own methods that validate captured account/result identities and original intents; errors remain safe transport/contract failures.
 */
export function createModuleNextStepApi(client:Pick<typeof api,"request">=api){
 return {
  async read(studentId:string,attemptId:string,isCurrent:()=>boolean,interactive=false):Promise<OwnModuleNextStep>{
   const raw=await client.request(`/student/training/module-results/${id(attemptId)}/choice?activity=${interactive ? "interactive" : "background"}`,"GET",undefined,true,undefined,false,isCurrent);
   return parseOwnModuleNextStep(raw,studentId,attemptId);
  },
  async save(studentId:string,attemptId:string,intent:ChooseModuleNextStepRequest,isCurrent:()=>boolean):Promise<ModuleNextStepReceipt>{
   return matchModuleNextStep(await client.request(`/student/training/module-results/${id(attemptId)}/choice`,"POST",intent,true,undefined,false,isCurrent),studentId,attemptId,intent);
  },
  async operation(studentId:string,attemptId:string,intent:ChooseModuleNextStepRequest,isCurrent:()=>boolean):Promise<ModuleNextStepReceipt|null>{
   const row=object(await client.request(`/student/training/module-choice-operations/${id(intent.operationId)}?activity=interactive`,"GET",undefined,true,undefined,false,isCurrent));
   if(row.found===false&&row.receipt===undefined) return null;
   if(row.found!==true) invalid();return matchModuleNextStep(row.receipt,studentId,attemptId,intent);
  },
 };
}
