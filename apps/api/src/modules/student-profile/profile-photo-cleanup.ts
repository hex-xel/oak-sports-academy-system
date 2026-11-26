import type {PrismaClient} from "@prisma/client";
import {parseRegistrationStorageEnv} from "../../config/registration-storage-env.js";
import {createPrivateRegistrationStorage,type RegistrationStorage} from "../documents/storage.js";

/** Exact terminal replacement selected by the restricted cleanup RPC; never a client-supplied path. */
export type ProfilePhotoCleanupItem=Readonly<{id:string;objectKey:string}>;
/** Server-only queue adapter; each operation commits independently of provider I/O. */
export type ProfilePhotoCleanupStore=Readonly<{
  candidates:()=>Promise<ProfilePhotoCleanupItem[]>;
  finish:(item:ProfilePhotoCleanupItem)=>Promise<boolean>;
}>;

/**
 * Remove at most 25 DB-selected terminal replacement objects, then acknowledge successful deletion.
 * @param store Restricted fixed-policy queue; never a request-derived selector.
 * @param storage Private adapter factory, resolved only for a nonempty batch.
 * @returns Aggregate counts without keys, credentials or Student data.
 * @throws Queue/configuration errors; individual remove/ack failures remain queued and are counted.
 * @remarks No transaction spans storage I/O. Tombstones are retained for delayed-write reconciliation.
 */
export async function runProfilePhotoCleanupBatch(store:ProfilePhotoCleanupStore,storage:()=>Pick<RegistrationStorage,"remove">):Promise<{cleaned:number;failed:number}>{
  const items=await store.candidates();
  if(items.length>25) throw new Error("Profile photo cleanup batch exceeded its bound.");
  if(!items.length) return {cleaned:0,failed:0};
  const provider=storage();let cleaned=0,failed=0;
  for(const item of items){
    try{await provider.remove(item.objectKey);if(await store.finish(item)) cleaned++;else failed++;}
    catch{failed++;}
  }
  return {cleaned,failed};
}

/**
 * Start an opt-in five-minute bounded replacement cleanup sweep using the restricted runtime.
 * @param client Existing configured runtime client; no new database target or privileged connection.
 * @returns Timer shutdown callback; disabled unless PROFILE_PHOTO_CLEANUP_ENABLED is exactly true.
 * @remarks No startup queries; one local batch at a time, safe static failures only. Apply migrations first.
 */
export function startProfilePhotoCleanup(client:PrismaClient):()=>void{
  if(process.env.PROFILE_PHOTO_CLEANUP_ENABLED!=="true") return()=>{};
  let pending=false;
  const store:ProfilePhotoCleanupStore={
    candidates:()=>client.$queryRaw<ProfilePhotoCleanupItem[]>`SELECT * FROM public.oak_profile_photo_cleanup_candidates()`,
    finish:async item=>{
      const [row]=await client.$queryRaw<Array<{done:boolean}>>`SELECT public.oak_finish_profile_photo_cleanup(${item.id}::uuid,${item.objectKey}) AS done`;
      return row?.done===true;
    },
  };
  const timer=setInterval(()=>{
    if(pending) return;pending=true;
    void runProfilePhotoCleanupBatch(store,()=>createPrivateRegistrationStorage(parseRegistrationStorageEnv()))
      .then(result=>{if(result.failed) console.error("Some replaced profile photos still need cleanup.");})
      .catch(()=>console.error("Profile photo cleanup sweep failed."))
      .finally(()=>{pending=false;});
  },300_000);
  timer.unref();return()=>clearInterval(timer);
}
