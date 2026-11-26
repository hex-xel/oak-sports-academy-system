import { api,ApiClientError } from "./api";
import { parseOwnModuleProgress } from "../../../packages/shared/src/module-progress-view";
/** Build own note-free progress reads using existing bearer transport. Captured account response binding; no cache, mutations or retries. */
export function createModuleProgressApi(request:typeof api.request=api.request){return {
 async read(userId:string,cursor:string|null=null,interactive=false){
  if(cursor!==null&&!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(cursor))throw new ApiClientError("API_CONFIGURATION");
  const path=`/student/training/progress?limit=20${cursor?`&cursor=${cursor}`:""}${interactive?"&activity=interactive":""}`;
  const value=await request(path,"GET");
  try{return parseOwnModuleProgress(value,userId);}catch{throw new ApiClientError("INVALID_RESPONSE");}
 }
};}
/** Stateless own-progress adapter; private assessment notes are never requested or stored. */
export const moduleProgressApi=createModuleProgressApi();
