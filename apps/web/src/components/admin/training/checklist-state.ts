import {MODULE_EVALUATION_CHECKLISTS,MODULE_EVALUATION_CHECKLIST_VERSION,type AdminModuleChecklistPage,type ModuleEvaluationResult,type ModuleChecklistReceipt} from "../../../../../../packages/shared/src/module-evaluations";
import {ModuleFailure} from "./module-client";
import {createChecklistClient,matchChecklistReceipt,type ChecklistClient,type ChecklistIntent} from "./checklist-client";
/** Private editor state; an uncertain original operation blocks new decisions and navigation. */
export type ChecklistView=Readonly<{page:AdminModuleChecklistPage|null;module:1|2;checked:readonly string[];result:ModuleEvaluationResult|"";remarks:string;
 busy:boolean;stale:boolean;denied:boolean;error:string|null;notice:string|null;retryAt:number;review:ChecklistIntent|null;pending:ChecklistIntent|null;
 canRetry:boolean;receipt:ModuleChecklistReceipt|null}>;

/**
 * Create an account/Student-bound confirmed checklist editor with original-operation recovery.
 * @param client Fixed transport dependency. @param operationId UUID source. @param now Clock for retry bounds.
 * @returns Observable form/history, explicit review/confirm/recovery and context reset.
 * @remarks No disk writes, automatic mutation retries or count-derived pass result. Identity is checked before/after I/O.
 */
export function createChecklistState(client:ChecklistClient=createChecklistClient(),operationId:()=>string=()=>globalThis.crypto.randomUUID(),now=Date.now){
 const initial=():ChecklistView=>({page:null,module:1,checked:[],result:"",remarks:"",busy:false,stale:true,denied:false,error:null,notice:null,retryAt:0,review:null,pending:null,canRetry:false,receipt:null});
 let state=initial(),account:string|null=null,student:string|null=null,generation=0,flight:Promise<void>|null=null;
 const listeners=new Set<()=>void>();
 const publish=(patch:Partial<ChecklistView>)=>{state={...state,...patch};listeners.forEach(listener=>listener());};
 const dirty=()=>state.checked.length>0||!!state.result||!!state.remarks.trim();
 const blocked=()=>state.busy||state.denied||!!state.pending||!!state.review||state.retryAt>now();
 function failure(error:unknown){
  const value=error instanceof ModuleFailure ? error : new ModuleFailure(502,"The response could not be verified. Reload eligibility or check the original operation.");
  if(value.status===401||value.status===403){publish({...initial(),denied:true,error:value.message});return;}
  publish({error:value.message,stale:true,...(value.status===429 ? {retryAt:now()+Math.max(1,value.retryAfter||60)*1000} : {})});
 }
 function run(work:(valid:()=>boolean,verify:()=>Promise<void>)=>Promise<void>):Promise<void>{
  if(!account||!student||state.denied||state.retryAt>now()) return Promise.resolve();if(flight) return flight;
  const actor=account,target=student,stamp=generation,valid=()=>account===actor&&student===target&&generation===stamp;
  const verify=async()=>{if(await client.identity()!==actor) throw new ModuleFailure(403,"Your Admin account changed. Reload before continuing.");};
  publish({busy:true,error:null});
  flight=Promise.resolve().then(async()=>{try{await verify();if(valid()) await work(valid,verify);}catch(error){if(valid()) failure(error);}
   finally{if(valid()){flight=null;publish({busy:false});}}});return flight;
 }
 async function accepted(raw:unknown,intent:ChecklistIntent,valid:()=>boolean,verify:()=>Promise<void>){
  const receipt=matchChecklistReceipt(raw,intent);await verify();if(!valid()) return;
  publish({receipt,pending:null,review:null,canRetry:false,checked:[],result:"",remarks:"",stale:true,
   notice:`Module ${receipt.module} evaluation saved. The Student's result notification was recorded.`});
  try{const page=await client.read(intent.studentId);await verify();if(valid()) publish({page,stale:false});}
  catch(error){if(valid()){failure(error);if(!state.denied) publish({notice:"The evaluation was saved. Reload current eligibility before another decision."});}}
 }
 async function save(intent:ChecklistIntent,valid:()=>boolean,verify:()=>Promise<void>,retry=false){
  publish({review:null,pending:intent,canRetry:false,notice:null});
  try{await accepted(await client.save(intent),intent,valid,verify);}catch(error){
   if(!valid()) return;
   if(!retry&&error instanceof ModuleFailure&&error.status>=400&&error.status<500) publish({pending:null,review:null,canRetry:false});
   failure(error);
  }
 }
 return {
  getSnapshot:()=>state,subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};},
  setContext(adminId:string|null,studentId:string|null){if(account===adminId&&student===studentId) return;account=adminId;student=studentId;generation++;flight=null;state=initial();listeners.forEach(listener=>listener());},
  isDirty:dirty,
  checkAccount:()=>run(async()=>{}),
  load(older=false){
   if(state.pending||state.review||dirty()) return Promise.resolve();
   return run(async(valid,verify)=>{const previous=state.page,cursor=older ? previous?.nextCursor??null : null;if(older&&!cursor) return;
    const page=await client.read(student!,cursor,true);await verify();if(!valid()) return;
    if(older&&previous){const last=previous.items.at(-1),first=page.items[0];
     if(!last||!first||`${first.recordedAt}/${first.id}`>=`${last.recordedAt}/${last.id}`||page.items.some(item=>previous.items.some(old=>old.id===item.id))) throw new ModuleFailure(502,"History changed. Reload the current results.");
     publish({page:{...page,items:[...previous.items,...page.items]},stale:false});
    }else publish({page,stale:false});
   });
  },
  chooseModule(module:1|2){if(blocked()||dirty()||state.stale) return;publish({module,checked:[],result:"",remarks:"",notice:null});},
  check(criterion:string,checked:boolean){if(blocked()||state.stale||!state.page?.modules.find(item=>item.module===state.module)?.canRecord) return;
   if(!MODULE_EVALUATION_CHECKLISTS[state.module].some(item=>item.id===criterion)) return;
   publish({checked:checked ? [...new Set([...state.checked,criterion])] : state.checked.filter(id=>id!==criterion)});
  },
  result(value:ModuleEvaluationResult|""){if(!blocked()&&!state.stale&&["","Passed","Needs improvement"].includes(value)) publish({result:value});},
  remarks(value:string){if(!blocked()&&!state.stale) publish({remarks:value.slice(0,1000)});},
  discard(){if(blocked()) return;publish({checked:[],result:"",remarks:"",error:null,notice:null});},
  review(){
   const source=state.page?.modules.find(item=>item.module===state.module);
   if(blocked()||state.stale||!student||!source?.canRecord) return false;
   if(!state.result){publish({error:"Choose the assessor's explicit result before reviewing."});return false;}
   const body=Object.freeze({operationId:operationId(),expectedVersion:source.version,module:state.module,
    checklistVersion:MODULE_EVALUATION_CHECKLIST_VERSION,demonstratedCriterionIds:Object.freeze([...state.checked]),result:state.result,
    ...(state.remarks.trim() ? {remarks:state.remarks.trim()} : {}),confirmed:true as const});
   publish({review:Object.freeze({studentId:student,body}),error:null});return true;
  },
  cancel(){if(!state.busy&&!state.pending) publish({review:null});},
  confirm(){const intent=state.review;if(!intent) return Promise.resolve();return run((valid,verify)=>save(intent,valid,verify));},
  recover(){const intent=state.pending;if(!intent) return Promise.resolve();return run(async(valid,verify)=>{
   const receipt=await client.operation(intent);await verify();if(!valid()) return;
   if(receipt) await accepted(receipt,intent,valid,verify);else publish({canRetry:true,error:"No committed result was found. You may retry only the original evaluation."});
  });},
  retryOriginal(){const intent=state.pending;if(!intent||!state.canRetry) return Promise.resolve();return run((valid,verify)=>save(intent,valid,verify,true));},
 };
}
