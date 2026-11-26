import type { AdminModuleProgressPage, ModuleProgressReceipt, ModuleStudentPage } from "@shared/renewals";
import { createModuleClient,ModuleFailure,type ModuleClient,type ModuleIntent } from "./module-client";
/** Private account-local progress state. Uncertain intents lock navigation/new writes until original-operation reconciliation. */
export type ModuleView=Readonly<{page:ModuleStudentPage|null;detail:AdminModuleProgressPage|null;studentName:string;search:string;note:string;
 busy:boolean;checkingAccount:boolean;stale:boolean;error:string|null;notice:string|null;denied:boolean;retryAt:number;review:ModuleIntent|null;pending:ModuleIntent|null;canRetry:boolean;receipt:ModuleProgressReceipt|null}>;
/** Build account-local explicit assessment state. Inject transport/UUID/clock for tests; no persistence, polling or automatic mutation retries. */
export function createModuleState(client:ModuleClient=createModuleClient(),operationId:()=>string=()=>globalThis.crypto.randomUUID(),now=Date.now){
 const initial=():ModuleView=>({page:null,detail:null,studentName:"",search:"",note:"",busy:false,checkingAccount:false,stale:true,error:null,notice:null,denied:false,retryAt:0,review:null,pending:null,canRetry:false,receipt:null});
 let state=initial(),account:string|null=null,generation=0,flight:Promise<void>|null=null;const listeners=new Set<()=>void>();
 const publish=(patch:Partial<ModuleView>)=>{state={...state,...patch};listeners.forEach(fn=>fn());};
 function failure(e:unknown){const f=e instanceof ModuleFailure?e:new ModuleFailure(0,"Could not verify the response. Reload or check the original operation.");
  if(f.status===401||f.status===403){publish({...initial(),denied:true,error:f.message});return;}
  publish({error:f.message,stale:true,...(f.status===429?{retryAt:now()+Math.max(1,f.retryAfter||60)*1000}:{})});
 }
 function run(work:(valid:()=>boolean,verify:()=>Promise<void>)=>Promise<void>,checkingAccount=false):Promise<void>{
  if(!account||state.denied||state.retryAt>now())return Promise.resolve();if(flight)return flight;
  const actor=account,stamp=generation;const valid=()=>account===actor&&stamp===generation;
  const verify=async()=>{if(await client.identity()!==actor)throw new ModuleFailure(403,"Your Admin account changed. Reload before continuing.");};
  publish({busy:true,checkingAccount,...(checkingAccount?{}:{error:null})});flight=(async()=>{await Promise.resolve();try{await verify();if(valid())await work(valid,verify);}catch(e){if(valid())failure(e);}finally{if(valid()){flight=null;publish({busy:false,checkingAccount:false});}}})();return flight;
 }
 async function accepted(receipt:ModuleProgressReceipt,valid:()=>boolean,verify:()=>Promise<void>){
  await verify();if(!valid())return;publish({receipt,pending:null,review:null,canRetry:false,note:"",notice:`Module ${receipt.progress.module} ${receipt.progress.state==="Completed"?"completion":"completion reversal"} saved. Package balances are unchanged.`,stale:true});
  try{const detail=await client.read(receipt.studentId);await verify();if(valid())publish({detail,stale:false});}catch(e){if(valid()){failure(e);if(!state.denied)publish({notice:"The module decision was saved. Current progress could not refresh; reload it before another change."});}}
 }
 async function save(intent:ModuleIntent,valid:()=>boolean,verify:()=>Promise<void>){
  publish({review:null,pending:intent,canRetry:false,notice:null});
  try{await accepted(await client.save(intent),valid,verify);}catch(e){if(!valid())return;
   if(e instanceof ModuleFailure&&e.status>=400&&e.status<500){publish({pending:null,review:null,canRetry:false});}failure(e);}
 }
 return {
 guardNavigation(){if(state.pending||state.review){publish({error:"Resolve or cancel the original decision before leaving this record."});return false;}return true;},
 checkAccount(){return run(async()=>{},true);},
 getSnapshot:()=>state,subscribe:(fn:()=>void)=>{listeners.add(fn);return()=>{listeners.delete(fn);};},
 setAccount(id:string|null){if(id===account)return;account=id;generation++;flight=null;state=initial();listeners.forEach(fn=>fn());},
 search(value:string){if(!state.busy&&!state.pending&&!state.review)publish({search:value.slice(0,80),page:null});},
 edit(value:string){if(!state.busy&&!state.pending&&!state.review)publish({note:value.slice(0,300)});},
 load(more=false,interactive=true){if(state.pending||state.review)return Promise.resolve();return run(async(valid,verify)=>{const cursor=more?state.page?.nextCursor??null:null;if(more&&!cursor)return;
  const page=await client.list(state.search,cursor,interactive);await verify();if(valid())publish({page:more&&state.page?{...page,items:[...state.page.items,...page.items.filter(r=>!state.page!.items.some(old=>old.studentId===r.studentId))]}:page});});},
 select(studentId:string,studentName:string){if(state.pending||state.review)return Promise.resolve();return run(async(valid,verify)=>{
  publish({detail:null,studentName,note:"",receipt:null,notice:null,stale:true});const detail=await client.read(studentId);await verify();if(valid())publish({detail,stale:false});});},
 refresh(more=false){if(state.pending||state.review||!state.detail)return Promise.resolve();const selected=state.detail;return run(async(valid,verify)=>{
  const cursor=more?selected.nextCursor:null;if(more&&!cursor)return;const next=await client.read(selected.studentId,cursor,true);await verify();
  if(valid())publish({detail:more?{...next,history:[...selected.history,...next.history.filter(r=>!selected.history.some(old=>old.id===r.id))]}:next,stale:false});});},
 review(module:1|2,action:"COMPLETE"|"REVERSE"){
  const row=state.detail?.modules.find(r=>r.module===module);if(!row||state.busy||state.stale||state.pending||state.denied||state.retryAt>now())return false;
  if(!(action==="COMPLETE"?row.canComplete:row.canReverse))return false;
  if(!state.note.trim()){publish({error:action==="COMPLETE"?"Enter an assessment note before completing this module.":"Enter a correction reason before reversing completion."});return false;}
  const base={operationId:operationId(),expectedVersion:row.version,confirmed:true as const};
  const intent:ModuleIntent={studentId:state.detail!.studentId,module,action,input:action==="COMPLETE"?{...base,assessmentNote:state.note.trim()}:{...base,reason:state.note.trim()}};
  publish({review:intent,error:null});return true;
 },
 cancel(){if(!state.busy&&!state.pending)publish({review:null});},
 confirm(){const intent=state.review;if(!intent||state.pending)return Promise.resolve();return run((valid,verify)=>save(intent,valid,verify));},
 recover(){const intent=state.pending;if(!intent)return Promise.resolve();return run(async(valid,verify)=>{const receipt=await client.operation(intent);await verify();if(!valid())return;
  if(receipt)await accepted(receipt,valid,verify);else publish({canRetry:true,error:null,notice:"No original result was found. Retry only the original decision; no new operation will be created."});});},
 retryOriginal(){const intent=state.pending;if(!intent||!state.canRetry)return Promise.resolve();return run((valid,verify)=>save(intent,valid,verify));},
 };
}
