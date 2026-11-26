import type {ChooseModuleNextStepRequest,ModuleNextStep,ModuleNextStepReceipt,OwnModuleNextStep} from "@oak/shared";
import {ApiClientError} from "../../lib/api";
import {createOperationId} from "../../lib/operation-id";
import {createModuleNextStepApi,matchModuleNextStep,parseOwnModuleNextStep} from "../../lib/module-next-step-api";
/** Volatile own preference and original pending intent; no enrollment/payment authority. */
export type ModuleNextStepView=Readonly<{current:OwnModuleNextStep|null;busy:boolean;stale:boolean;denied:boolean;error:string|null;notice:string|null;
 retryAt:number;review:ChooseModuleNextStepRequest|null;pending:ChooseModuleNextStepRequest|null;canRetry:boolean}>;
/**
 * Create an own account/result-bound preference controller with explicit confirmation and recovery.
 * @param gateway Fixed transport or test dependency. @param operationId Non-authorizing UUID factory. @param now Retry clock.
 * @returns Observable load/review/save/recovery lifecycle. Late context replies are discarded; permission loss clears private state.
 * @remarks No automatic mutation retry, package/application change or persistent local storage.
 */
export function createModuleNextStepState(gateway=createModuleNextStepApi(),operationId:()=>string=createOperationId,now=Date.now){
 const initial=():ModuleNextStepView=>({current:null,busy:false,stale:true,denied:false,error:null,notice:null,retryAt:0,review:null,pending:null,canRetry:false});
 let account:string|null=null,attempt:string|null=null,generation=0,flight:Promise<void>|null=null,state=initial();
 const listeners=new Set<()=>void>();
 const publish=(patch:Partial<ModuleNextStepView>)=>{state={...state,...patch};listeners.forEach(listener=>listener());};
 function failure(error:unknown){
  if(error instanceof ApiClientError&&[401,403].includes(error.status)){
   publish({...initial(),denied:true,error:"Your next-step choice is unavailable. Please sign in again."});return;
  }
  const limited=error instanceof ApiClientError&&error.status===429;
  const wait=error instanceof ApiClientError&&error.retryAfter&&/^\d{1,6}$/.test(error.retryAfter) ? Math.max(1,Number(error.retryAfter)) : 60;
  publish({stale:true,error:limited ? "Too many requests. Wait before trying again."
   : error instanceof ApiClientError&&error.status===409 ? "Your assessment or saved choice changed. Reload before choosing again."
   : "Could not confirm the response. Check your connection and retry loading, or check the original save.",retryAt:limited ? now()+wait*1000 : 0});
 }
 function run(work:(user:string,target:string,valid:()=>boolean)=>Promise<void>):Promise<void>{
  if(!account||!attempt||state.denied||now()<state.retryAt) return Promise.resolve();if(flight) return flight;
  const user=account,target=attempt,current=generation,valid=()=>account===user&&attempt===target&&generation===current;
  publish({busy:true,error:null});flight=Promise.resolve().then(async()=>{try{if(valid()) await work(user,target,valid);}catch(error){if(valid()) failure(error);}
   finally{if(valid()){flight=null;publish({busy:false});}}});return flight;
 }
 async function accepted(receipt:ModuleNextStepReceipt,user:string,target:string,intent:ChooseModuleNextStepRequest,valid:()=>boolean){
  const saved=matchModuleNextStep(receipt,user,target,intent);if(!valid()) return;
  publish({current:{studentId:user,attemptId:target,canChoose:state.current?.canChoose??false,version:saved.version,choice:saved},pending:null,review:null,canRetry:false,stale:true,
   notice:"Your next-step preference was saved. Enrollment and payment remain separate."});
  try{const raw=await gateway.read(user,target,valid);if(valid()) publish({current:parseOwnModuleNextStep(raw,user,target),stale:false});}
  catch(error){if(valid()){failure(error);if(!state.denied) publish({notice:"Your preference was saved. Reload before changing it again."});}}
 }
 async function save(user:string,target:string,intent:ChooseModuleNextStepRequest,valid:()=>boolean,retry=false){
  publish({review:null,pending:intent,canRetry:false,notice:null});
  try{await accepted(await gateway.save(user,target,intent,valid),user,target,intent,valid);}
  catch(error){if(!valid()) return;
   if(!retry&&error instanceof ApiClientError&&error.status>=400&&error.status<500) publish({pending:null,review:null,canRetry:false});failure(error);
  }
 }
 return {
  getSnapshot:()=>state,subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};},
  setContext(studentId:string|null,attemptId:string|null){if(studentId===account&&attemptId===attempt) return;account=studentId;attempt=attemptId;generation++;flight=null;state=initial();listeners.forEach(listener=>listener());},
  load(interactive=false){if(state.pending||state.review) return Promise.resolve();return run(async(user,target,valid)=>{
   const raw=await gateway.read(user,target,valid,interactive);if(valid()) publish({current:parseOwnModuleNextStep(raw,user,target),stale:false});
  });},
  review(choice:ModuleNextStep){if(state.busy||state.denied||state.pending||state.review||state.stale||now()<state.retryAt||!state.current?.canChoose||state.current.choice?.choice===choice) return false;
   if(choice!=="proceed"&&choice!=="repeat") return false;
   publish({review:Object.freeze({operationId:operationId(),expectedVersion:state.current.version,choice,confirmed:true}),error:null});return true;
  },
  cancel(){if(!state.busy&&!state.pending) publish({review:null});},
  confirm(){const intent=state.review;if(!intent) return Promise.resolve();return run((user,target,valid)=>save(user,target,intent,valid));},
  recover(){const intent=state.pending;if(!intent) return Promise.resolve();return run(async(user,target,valid)=>{
   const receipt=await gateway.operation(user,target,intent,valid);if(!valid()) return;
   if(receipt) await accepted(receipt,user,target,intent,valid);else publish({canRetry:true,error:"No committed choice was found. You may retry only the original choice."});
  });},
  retryOriginal(){const intent=state.pending;if(!intent||!state.canRetry) return Promise.resolve();return run((user,target,valid)=>save(user,target,intent,valid,true));},
 };
}
