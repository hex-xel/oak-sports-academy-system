import type {ProfilePhotoAttempt,ProfilePhotoSaveReceipt,ProfilePhotoDecision} from "@oak/shared";
import {api,ApiClientError} from "./api";
import {readRegistrationImage,type RegistrationImage} from "./registration-image";
const base="/student/profile/photo";
const invalid=():never=>{throw new ApiClientError("INVALID_RESPONSE");};
const object=(v:unknown):Record<string,unknown>=>v!==null && typeof v==="object" && !Array.isArray(v) ? v as Record<string,unknown> : invalid();
const id=(v:unknown):string=>typeof v==="string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v) ? v.toLowerCase() : invalid();
const version=(v:unknown):number=>typeof v==="number" && Number.isInteger(v) && v>=1 && v<=2147483647 ? v : invalid();

/** Validate an original save receipt against its requested operation/photo, stripping unrelated fields. */
export function parsePhotoSaveReceipt(value:unknown,operation:string,photoId?:string):ProfilePhotoSaveReceipt{
  const r=object(value),photo=id(r.id),op=id(r.operationId);
  if(op!==id(operation) || (photoId!==undefined && photo!==id(photoId)) || typeof r.savedAt!=="string" ||
    !Number.isFinite(Date.parse(r.savedAt)) || new Date(r.savedAt).toISOString()!==r.savedAt) return invalid();
  return {id:photo,operationId:op,version:version(r.version),savedAt:r.savedAt};
}
/** Validate a correlated own attempt and coherent lifecycle; keys/owner claims never enter editor state. */
export function parsePhotoAttempt(value:unknown,operation:string,photoId?:string):ProfilePhotoAttempt{
  const r=object(value),photo=id(r.id),op=id(r.operationId),v=version(r.version);
  if(op!==id(operation) || (photoId!==undefined && photo!==id(photoId)) || !["Staged","Ready","Saved","Cancelled"].includes(String(r.state))) return invalid();
  const state=r.state as ProfilePhotoAttempt["state"];
  const receipt=state==="Saved" ? parsePhotoSaveReceipt(r.receipt,op,photo) : r.receipt===null ? null : invalid();
  if((state==="Staged" && v!==1) || (state==="Ready" && v!==2) || (state==="Saved" && (!receipt || receipt.version>v)) ||
    (state==="Cancelled" && v<2)) return invalid();
  return {id:photo,operationId:op,version:v,state,receipt};
}

/**
 * Create a fixed-route photo client with runtime response checks and account-generation fencing.
 * @param options Trusted transport/local-file reader overrides for native-free checks.
 * @returns Explicit upload/status/save/cancel calls; no automatic retry or private file persistence.
 * @throws Safe local/transport/response errors; stale account work stops before sending image bytes.
 */
export function createProfilePhotoClient(options:{transport?:Pick<typeof api,"request">;readImage?:(image:RegistrationImage)=>Promise<Blob>}={}){
  const transport=options.transport??api,reader=options.readImage??readRegistrationImage;
  const current=(check?:()=>boolean)=>{if(check && !check()) throw new ApiClientError("STALE_REQUEST");};
  return {
    /** Read a volatile local file and upload only while its original account generation is current. */
    async upload(operation:string,image:RegistrationImage,check?:()=>boolean):Promise<ProfilePhotoAttempt>{
      current(check);const op=id(operation),blob=await reader(image);current(check);
      const raw=await transport.request(`${base}/upload`,"POST",undefined,true,{blob,mimeType:image.mimeType,extension:image.extension,operationId:op,profilePhoto:true},false,check);
      const attempt=parsePhotoAttempt(raw,op);if(attempt.state!=="Ready" && attempt.state!=="Saved") return invalid();return attempt;
    },
    /** Recover only the original operation; a missing attempt is returned explicitly. */
    async status(operation:string,check?:()=>boolean):Promise<ProfilePhotoAttempt|null>{
      const op=id(operation);const raw=object(await transport.request(`${base}/operations/${op}`,"GET",undefined,true,undefined,false,check));
      return raw.attempt===null ? null : parsePhotoAttempt(raw.attempt,op);
    },
    /** Submit the retained Ready identity/version and validate its immutable result. */
    async save(request:ProfilePhotoDecision,check?:()=>boolean):Promise<ProfilePhotoSaveReceipt>{
      const body={operationId:id(request.operationId),photoId:id(request.photoId),expectedVersion:version(request.expectedVersion)};
      return parsePhotoSaveReceipt(await transport.request(`${base}/save`,"POST",body,true,undefined,false,check),body.operationId,body.photoId);
    },
    /** Cancel an unsaved original attempt; no current-photo deletion is requested. */
    async cancel(request:ProfilePhotoDecision,check?:()=>boolean):Promise<ProfilePhotoAttempt>{
      const body={operationId:id(request.operationId),photoId:id(request.photoId),expectedVersion:version(request.expectedVersion)};
      const attempt=parsePhotoAttempt(await transport.request(`${base}/cancel`,"POST",body,true,undefined,false,check),body.operationId,body.photoId);
      if(attempt.state!=="Cancelled") return invalid();return attempt;
    },
  };
}
