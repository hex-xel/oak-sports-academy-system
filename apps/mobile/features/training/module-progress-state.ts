import type { StudentModuleProgressPage } from "@oak/shared";
import { ApiClientError } from "../../lib/api";
/** Account-local own progress state; last loaded data is explicitly stale after failure. */
export type OwnModuleView=Readonly<{page:StudentModuleProgressPage|null;busy:boolean;loaded:boolean;stale:boolean;error:string|null;retryAt:number}>;
/** Native-free read-only state. Account changes discard private data/in-flight replies; no automatic retries or mutation authority. */
export function createOwnModuleState(read:(id:string,cursor:string|null,interactive:boolean)=>Promise<StudentModuleProgressPage>,now=Date.now){
 const initial=():OwnModuleView=>({page:null,busy:false,loaded:false,stale:true,error:null,retryAt:0});
 let state=initial(),account:string|null=null,generation=0,flight:Promise<void>|null=null;const listeners=new Set<()=>void>();
 const publish=(patch:Partial<OwnModuleView>)=>{state={...state,...patch};listeners.forEach(fn=>fn());};
 return {getSnapshot:()=>state,subscribe:(fn:()=>void)=>{listeners.add(fn);return()=>{listeners.delete(fn);};},
 setAccount(id:string|null){if(account===id)return;account=id;generation++;flight=null;state=initial();listeners.forEach(fn=>fn());},
 load(interactive=false,more=false):Promise<void>{
  if(!account||state.retryAt>now())return Promise.resolve();if(flight)return flight;
  const id=account,stamp=generation,before=state.page,cursor=more?before?.nextCursor??null:null;
  if(more&&!cursor)return Promise.resolve();const valid=()=>account===id&&generation===stamp;publish({busy:true,error:null});
  flight=(async()=>{await Promise.resolve();try{const page=await read(id,cursor,interactive);if(!valid())return;
   if(page.studentId!==id)throw new ApiClientError("INVALID_RESPONSE");
   publish({page:more&&before?{...page,history:[...before.history,...page.history.filter(r=>!before.history.some(old=>old.id===r.id))]}:page,loaded:true,stale:false});
  }catch(e){if(!valid())return;const denied=e instanceof ApiClientError&&(e.status===401||e.status===403);
   const limited=e instanceof ApiClientError&&e.status===429;const wait=e instanceof ApiClientError&&e.retryAfter&&/^\d{1,5}$/.test(e.retryAfter)?Math.max(1,Number(e.retryAfter)):60;
   publish({...(denied?initial():{}),loaded:true,stale:true,error:denied?"Your session changed. Sign in again to view your progress.":limited?"Too many requests. Wait before refreshing progress.":e instanceof ApiClientError&&e.code==="API_CONFIGURATION"?"Module progress is unavailable. Reload the app, then retry.":e instanceof ApiClientError&&e.code==="INVALID_RESPONSE"?"Could not verify module progress. Refresh, or contact the academy if this continues.":e instanceof ApiClientError&&e.code==="TIMEOUT"?"Loading module progress timed out. Please retry.":"Could not load module progress. Check your connection, then retry.",retryAt:limited?now()+wait*1000:0});
  }finally{if(valid()){flight=null;publish({busy:false});}}})();return flight;
 }};
}
