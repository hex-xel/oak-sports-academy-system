import type {StudentBeltRecord} from "@oak/shared";
import {ApiClientError} from "../../lib/api";
import {fetchStudentBeltRecord,parseStudentBeltRecord} from "../../lib/belts-api";
/** Volatile own belt read with explicit loading/recovery and optional last good record. */
export type BeltViewState=Readonly<{record:StudentBeltRecord|null;busy:boolean;error:string|null;retryAt:number}>;
/** Native-free guarded loader; receives no foreign selector or write authority. */
export type BeltLoader=(studentId:string,isCurrent:()=>boolean)=>Promise<unknown>;

/**
 * Create an account-bound belt reader for Profile and the independent initial-award notification.
 * @param loader Single-request dependency; defaults to the fixed private endpoint.
 * @returns Snapshot/subscription, account reset and explicit coalesced load/retry.
 * @remarks No disk storage, auto-retry or inferred awards. Session/permission failures clear private data.
 */
export function createBeltState(loader:BeltLoader=fetchStudentBeltRecord){
  let account:string|null=null,generation=0,pending:Promise<void>|null=null;
  let state:BeltViewState={record:null,busy:false,error:null,retryAt:0};
  const listeners=new Set<()=>void>();
  const publish=(next:BeltViewState)=>{state=next;listeners.forEach(listener=>listener());};
  return {
    getSnapshot:()=>state,
    subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};},
    setAccount:(studentId:string|null)=>{account=studentId;generation++;pending=null;publish({record:null,busy:false,error:null,retryAt:0});},
    load():Promise<void>{
      if(!account || Date.now()<state.retryAt) return Promise.resolve();if(pending) return pending;
      const user=account,current=generation,previous=state.record,isCurrent=()=>account===user && generation===current;
      publish({...state,busy:true,error:null});
      pending=Promise.resolve().then(async()=>{
        try{
          if(!isCurrent()) return;const raw=await loader(user,isCurrent);if(!isCurrent()) return;
          publish({record:parseStudentBeltRecord(raw,user),busy:false,error:null,retryAt:0});
        }catch(error){
          if(!isCurrent()) return;
          const denied=error instanceof ApiClientError && [401,403].includes(error.status),limited=error instanceof ApiClientError && error.status===429;
          const wait=error instanceof ApiClientError && error.retryAfter && /^\d{1,6}$/.test(error.retryAfter) ? Math.max(1,Number(error.retryAfter)) : 60;
          publish({record:denied ? null : previous,busy:false,
            error:error instanceof ApiClientError && error.status===401 ? "Your session has ended. Please sign in again."
              : denied ? "Belt records are unavailable for this account." : limited ? "Too many requests. Wait before trying again."
              : "Could not load your belt record. Check your connection and retry.",
            retryAt:limited ? Date.now()+wait*1000 : 0});
        }finally{if(isCurrent()) pending=null;}
      });return pending;
    },
  };
}
