import type {ProfilePhotoAttempt,ProfilePhotoSaveReceipt} from "@oak/shared";
import {ApiClientError} from "../../lib/api";
import {RegistrationImageError,type RegistrationImage} from "../../lib/registration-image";
import {createOperationId} from "../../lib/operation-id";
import {createProfilePhotoClient,parsePhotoAttempt,parsePhotoSaveReceipt} from "../../lib/profile-photo-replacement-api";

type Mutation="upload"|"save"|"cancel";
/** Volatile account-local editor state; unknown results retain the original image/operation until recovery. */
export type PhotoEditorState=Readonly<{phase:"idle"|"selected"|"ready"|"saved"|"unknown";image:RegistrationImage|null;
  attempt:ProfilePhotoAttempt|null;receipt:ProfilePhotoSaveReceipt|null;busy:Mutation|"recover"|null;unknown:Mutation|null;
  error:string|null;notice:string|null;retryAt:number;stale:boolean}>;
/** Trusted transport/time/operation overrides for native-free lifecycle checks. */
export type PhotoEditorDependencies=ReturnType<typeof createProfilePhotoClient>&{newOperation:()=>string;now:()=>number};
const empty=():PhotoEditorState=>({phase:"idle",image:null,attempt:null,receipt:null,busy:null,unknown:null,error:null,notice:null,retryAt:0,stale:false});

/**
 * Bind photo edits and unknown-operation recovery to one account generation without persistence.
 * @param overrides Trusted native-free transport/time overrides; production uses the fixed photo client.
 * @returns Snapshot/subscription, account clearing, selection, upload/save/cancel and original-result recovery.
 * @throws No asynchronous transport failures escape; safe feedback is published instead. No automatic retries.
 * @remarks Switching accounts clears private references and fences file/token waits before dispatch.
 */
export function createProfilePhotoEditorState(overrides:Partial<PhotoEditorDependencies>={}){
  const deps:PhotoEditorDependencies={...createProfilePhotoClient(),newOperation:createOperationId,now:Date.now,...overrides};
  let account:string|null=null,generation=0,operation:string|null=null,state=empty(),pending:Promise<void>|null=null;
  const listeners=new Set<()=>void>();
  const publish=(patch:Partial<PhotoEditorState>)=>{state={...state,...patch};listeners.forEach(fn=>fn());};
  function apply(value:ProfilePhotoAttempt,op:string){
    const attempt=parsePhotoAttempt(value,op,state.attempt?.id);
    if(attempt.state==="Saved"){
      publish({phase:"saved",attempt,receipt:attempt.receipt,image:null,unknown:null,stale:false,error:null,notice:"Profile photo saved."});
    }else if(attempt.state==="Cancelled"){
      operation=null;publish({...empty(),notice:"Photo change cancelled."});
    }else publish({phase:attempt.state==="Ready" ? "ready" : "selected",attempt,receipt:null,unknown:null,stale:false,error:null,
      notice:attempt.state==="Ready" ? "Photo uploaded. Save it to replace your current photo." : "Retry the original upload to continue."});
  }
  function run(kind:Mutation|"recover",work:(op:string,current:()=>boolean)=>Promise<void>):Promise<void>{
    if(pending) return pending;
    if(state.busy) return Promise.resolve();
    if(!account || !operation || deps.now()<state.retryAt) return Promise.resolve();
    const currentGeneration=generation,user=account,op=operation;
    const current=()=>generation===currentGeneration && account===user;
    const originalUnknown=state.unknown;
    publish({busy:kind,error:null,notice:null});
    if(!current()) return Promise.resolve();
    pending=Promise.resolve().then(async()=>{
      try{if(current()) await work(op,current);}
      catch(failure){
        if(!current()) return;
        const remote=failure instanceof ApiClientError ? failure : null;
        const definite=remote!==null && remote.status>=400 && remote.status<500;
        const uncertain=!(failure instanceof RegistrationImageError) && !definite;
        const unknown=kind==="recover" ? originalUnknown : originalUnknown==="upload" ? originalUnknown : uncertain ? kind : null;
        const wait=remote?.status===429 ? deps.now()+((remote.retryAfter && /^\d{1,6}$/.test(remote.retryAfter)) ? Math.max(1,Number(remote.retryAfter)) : 60)*1000 : 0;
        publish({phase:unknown ? "unknown" : state.attempt?.state==="Ready" ? "ready" : state.image ? "selected" : "idle",
          unknown,stale:remote?.code==="PROFILE_PHOTO_CONFLICT",retryAt:wait,
          error:remote?.status===401 ? "Your session has ended. Please sign in again."
            : remote?.code==="PROFILE_PHOTO_CONFLICT" ? "Your photo changed. Cancel this attempt and reload before choosing another photo."
            : remote?.status===429 ? "Too many requests. Wait before retrying."
            : failure instanceof RegistrationImageError ? failure.message
            : unknown ? "The result is not confirmed. Check the original result or retry the original request."
            : "The photo could not be updated. Check your connection and try again."});
      }finally{if(current()){pending=null;publish({busy:null});}}
    });
    return pending;
  }
  const upload=()=>run("upload",async(op,current)=>{
    const image=state.image;if(!image) return;
    const result=await deps.upload(op,image,current);if(current()) apply(result,op);
  });
  const save=()=>run("save",async(op,current)=>{
    const attempt=state.attempt;if(!attempt || attempt.state!=="Ready") return;
    const raw=await deps.save({operationId:op,photoId:attempt.id,expectedVersion:attempt.version},current);
    if(!current()) return;
    const receipt=parsePhotoSaveReceipt(raw,op,attempt.id);
    apply({...attempt,state:"Saved",version:Math.max(attempt.version,receipt.version),receipt},op);
  });
  const cancel=()=>run("cancel",async(op,current)=>{
    const attempt=state.attempt;
    if(!attempt){if(current()){operation=null;publish({...empty(),notice:"Photo change cancelled."});}return;}
    const result=await deps.cancel({operationId:op,photoId:attempt.id,expectedVersion:attempt.version},current);
    if(current()) apply(result,op);
  });
  return {
    getSnapshot:()=>state,
    subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};},
    setAccount(user:string|null){if(user===account) return;account=user;generation++;operation=null;pending=null;state=empty();publish({});},
    select(image:RegistrationImage):boolean{
      if(!account || pending || state.busy || state.unknown || (state.attempt && state.phase!=="saved")) return false;
      operation=deps.newOperation();publish({...empty(),phase:"selected",image:Object.freeze({...image})});return true;
    },
    upload:()=>state.unknown || state.stale || !state.image ? Promise.resolve() : upload(),
    save:()=>state.unknown || state.stale || state.attempt?.state!=="Ready" ? Promise.resolve() : save(),
    cancel:()=>state.unknown || state.phase==="saved" ? Promise.resolve() : cancel(),
    recover:()=>run("recover",async(op,current)=>{
      const result=await deps.status(op,current);if(!current()) return;
      if(result) apply(result,op);
      else if(state.unknown==="save") throw new ApiClientError("INVALID_RESPONSE");
      else publish({phase:state.image ? "selected" : "idle",attempt:null,unknown:null,stale:false,error:null,notice:"No recorded upload yet. Retry the original upload."});
    }),
    retryOriginal:()=>state.unknown==="upload" ? upload() : state.unknown==="save" ? save() : state.unknown==="cancel" ? cancel() : Promise.resolve(),
  };
}
