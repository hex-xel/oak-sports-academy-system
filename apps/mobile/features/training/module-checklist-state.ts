import type {OwnModuleChecklistPage} from "@oak/shared";
import {ApiClientError} from "../../lib/api";
import {fetchModuleChecklists,parseModuleChecklists} from "../../lib/module-checklists-api";
/** Volatile own results; previously loaded content is labelled stale on recoverable errors. */
export type ModuleChecklistState=Readonly<{page:OwnModuleChecklistPage|null;busy:boolean;error:string|null;retryAt:number}>;
/** Account-bound single-page transport dependency; no caller-supplied Student authority. */
export type ModuleChecklistLoader=(studentId:string,isCurrent:()=>boolean,interactive:boolean,cursor?:string)=>Promise<unknown>;

/**
 * Keep result loads/pagination private to the current account and discard late responses.
 * @param loader Fixed-endpoint transport or native-free test dependency.
 * @returns Observable volatile state, account reset and coalesced explicit load/retry.
 * @remarks Permission/session failures clear data; rate limits prevent retry storms. No disk writes or mutations.
 */
export function createModuleChecklistState(loader:ModuleChecklistLoader=fetchModuleChecklists){
  let account:string|null=null,generation=0,pending:Promise<void>|null=null;
  let state:ModuleChecklistState={page:null,busy:false,error:null,retryAt:0};
  const listeners=new Set<()=>void>();
  const publish=(next:ModuleChecklistState)=>{state=next;listeners.forEach(listener=>listener());};
  return {
    getSnapshot:()=>state,
    subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};},
    setAccount:(studentId:string|null)=>{account=studentId;generation++;pending=null;publish({page:null,busy:false,error:null,retryAt:0});},
    load(interactive=false,older=false):Promise<void>{
      if(!account||Date.now()<state.retryAt) return Promise.resolve();if(pending) return pending;
      const user=account,current=generation,previous=state.page,cursor=older ? previous?.nextCursor??undefined : undefined;
      if(older&&!cursor) return Promise.resolve();
      const isCurrent=()=>account===user&&generation===current;
      publish({...state,busy:true,error:null});
      pending=Promise.resolve().then(async()=>{
        try{
          if(!isCurrent()) return;const raw=await loader(user,isCurrent,interactive,cursor);if(!isCurrent()) return;
          const page=parseModuleChecklists(raw,user);
          if(older&&previous){
            const last=previous.items.at(-1),first=page.items[0];
            if(!first||!last||`${first.recordedAt}/${first.id}`>=`${last.recordedAt}/${last.id}`
              ||page.items.some(item=>previous.items.some(old=>old.id===item.id))) throw new ApiClientError("INVALID_RESPONSE");
            publish({page:{...page,items:[...previous.items,...page.items]},busy:false,error:null,retryAt:0});
          }else publish({page,busy:false,error:null,retryAt:0});
        }catch(error){
          if(!isCurrent()) return;
          const denied=error instanceof ApiClientError&&[401,403].includes(error.status),limited=error instanceof ApiClientError&&error.status===429;
          const wait=error instanceof ApiClientError&&error.retryAfter&&/^\d{1,6}$/.test(error.retryAfter) ? Math.max(1,Number(error.retryAfter)) : 60;
          publish({page:denied ? null : previous,busy:false,retryAt:limited ? Date.now()+wait*1000 : 0,
            error:denied ? "Evaluation results are unavailable. Please sign in again."
              : limited ? "Too many requests. Wait before trying again."
              : error instanceof ApiClientError&&error.code==="TIMEOUT" ? "Loading evaluation results timed out. Please retry."
              : "Could not load evaluation results. Check your connection and retry."});
        }finally{if(isCurrent()) pending=null;}
      });return pending;
    },
  };
}
