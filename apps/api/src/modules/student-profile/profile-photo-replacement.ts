import {createHash,randomUUID} from "node:crypto";
import type {PrismaClient} from "@prisma/client";
import type {ProfilePhotoSaveReceipt,ProfilePhotoAttempt} from "@oak/shared";
import {z} from "zod";
import {withSession} from "../../lib/prisma.js";
import {ApiError} from "../../middleware/error-handler.js";
import {validateRegistrationImage,type ImageInput} from "../documents/image-validation.js";
import type {RegistrationStorage} from "../documents/storage.js";

const uuid=z.string().uuid().transform(value=>value.toLowerCase());
const receiptSchema=z.object({id:uuid,operationId:uuid,version:z.number().int().positive(),savedAt:z.string().datetime({precision:3})}).strict();
const photoSchema=z.object({id:uuid,userId:uuid,applicationId:uuid,operationId:uuid,objectKey:z.string().max(255),
  mimeType:z.enum(["image/png","image/jpeg"]),byteSize:z.number().int().min(5120).max(5242880),checksum:z.string().regex(/^[0-9a-f]{64}$/),
  state:z.enum(["STAGED","READY","CURRENT","RETIRED","FAILED"]),version:z.number().int().positive(),saveReceipt:receiptSchema.nullable()});
const uploadRequest=z.object({operationId:uuid}).strict();
const decisionRequest=z.object({operationId:uuid,photoId:uuid,expectedVersion:z.number().int().min(1).max(2147483647)}).strict();
type Photo=z.infer<typeof photoSchema>;
export type {ProfilePhotoSaveReceipt,ProfilePhotoAttempt} from "@oak/shared";
const digest=(value:string|Buffer)=>createHash("sha256").update(value).digest("hex");
function expose(photo:Photo):ProfilePhotoAttempt{
  return {id:photo.id,operationId:photo.operationId,version:photo.version,
    state:photo.saveReceipt ? "Saved" : photo.state==="READY" ? "Ready" : photo.state==="FAILED" ? "Cancelled" : "Staged",receipt:photo.saveReceipt};
}

/**
 * Compose verified own-photo uploads and explicit saves with provider I/O outside transactions.
 * @param options Trusted private storage and optional restricted test client.
 * @returns Upload/status/save/cancel operations accepting no owner, application, storage key or URL.
 * @throws Safe session/validation/conflict/storage errors; SQL failures remain subject to the static API handler.
 * @remarks No HTTP route is mounted here. Failed/unknown uploads retain their operation for explicit recovery;
 * cancellation and retirement queue durable cleanup, without deleting a possibly still-in-flight object.
 */
export function createProfilePhotoReplacementService(options:{storage:RegistrationStorage;client?:PrismaClient}){
  async function rpc(token:string,action:string,operationId:string,id:string|null=null,version:number|null=null,input:unknown={}):Promise<Photo|null>{
    return withSession(digest(token),async(tx,user)=>{
      if(user.role!=="STUDENT") throw new ApiError("FORBIDDEN");
      const rows=await tx.$queryRaw<Array<{outcome:string;payload:unknown}>>`SELECT * FROM public.oak_profile_photo_operation(
        ${action}::text,${operationId}::uuid,${id}::uuid,${version}::integer,${JSON.stringify(input)}::jsonb)`;
      const row=rows[0];if(rows.length!==1 || !row) throw new ApiError("INTERNAL_ERROR");
      if(row.outcome==="NOT_FOUND" && action==="READ") return null;
      if(row.outcome==="FORBIDDEN") throw new ApiError("FORBIDDEN");
      if(row.outcome==="INVALID") throw new ApiError("VALIDATION_ERROR");
      if(row.outcome==="CONFLICT" || row.outcome==="NOT_FOUND") throw new ApiError("PROFILE_PHOTO_CONFLICT");
      if(row.outcome!=="OK") throw new ApiError("INTERNAL_ERROR");
      const result=z.object({photo:photoSchema,changed:z.boolean()}).strict().safeParse(row.payload);
      if(!result.success) throw new ApiError("INTERNAL_ERROR");
      const photo=result.data.photo;
      if(photo.userId!==user.id || photo.operationId!==operationId || (id!==null && action!=="STAGE" && photo.id!==id) ||
        photo.objectKey!==`${photo.applicationId}/${photo.id}.${photo.mimeType==="image/png" ? "png" : "jpg"}` ||
        (photo.saveReceipt && (photo.saveReceipt.id!==photo.id || photo.saveReceipt.operationId!==operationId))) throw new ApiError("INTERNAL_ERROR");
      return photo;
    },options.client,action==="READ" ? "background" : "interactive");
  }
  async function verify(photo:Photo){
    if(!options.storage.download) throw new ApiError("INTERNAL_ERROR");
    try{
      const stored=await options.storage.download(photo.objectKey);
      if(!Buffer.isBuffer(stored.bytes) || stored.mimeType!==photo.mimeType || stored.bytes.length!==photo.byteSize || digest(stored.bytes)!==photo.checksum){
        throw new ApiError("INTERNAL_ERROR");
      }
    }catch{throw new ApiError("INTERNAL_ERROR");}
  }
  return {
    /** Verify the current Student/registration before a route buffers image bytes; creates no attempt. */
    async authorize(token:string,input:unknown):Promise<void>{
      const request=uploadRequest.parse(input);await rpc(token,"READ",request.operationId);
    },
    /** Validate/re-encode an authorized owner's file, verify stored bytes, and return a Ready or previously Saved attempt. */
    async upload(token:string,input:unknown,content:ImageInput):Promise<ProfilePhotoAttempt>{
      const request=uploadRequest.parse(input);
      await rpc(token,"READ",request.operationId);
      const image=await validateRegistrationImage(content);
      const stage=await rpc(token,"STAGE",request.operationId,randomUUID(),null,{mimeType:image.mimeType,byteSize:image.byteSize,
        width:image.width,height:image.height,checksum:image.checksum});
      if(!stage) throw new ApiError("INTERNAL_ERROR");
      if(stage.saveReceipt || stage.state==="READY") return expose(stage);
      if(stage.state!=="STAGED") throw new ApiError("PROFILE_PHOTO_CONFLICT");
      // A lost create acknowledgement is recoverable only by verifying the exact reserved object.
      try{await options.storage.upload(stage.objectKey,image);}catch{/* Verification decides whether the exact bytes reached storage. */}
      await verify(stage);
      const ready=await rpc(token,"READY",request.operationId,stage.id,stage.version);
      if(!ready || (ready.state!=="READY" && !ready.saveReceipt)) throw new ApiError("INTERNAL_ERROR");
      return expose(ready);
    },
    /** Read only this owner's recorded attempt for unknown-outcome recovery; missing attempts return null. */
    async status(token:string,operationId:string):Promise<ProfilePhotoAttempt|null>{
      const photo=await rpc(token,"READ",uuid.parse(operationId));return photo ? expose(photo) : null;
    },
    /** Reverify Ready bytes, then save atomically; saved retries return the original receipt without another storage write. */
    async save(token:string,input:unknown):Promise<ProfilePhotoSaveReceipt>{
      const request=decisionRequest.parse(input);const photo=await rpc(token,"READ",request.operationId);
      if(!photo || photo.id!==request.photoId || (!photo.saveReceipt && photo.state!=="READY")) throw new ApiError("PROFILE_PHOTO_CONFLICT");
      if(!photo.saveReceipt) await verify(photo);
      const saved=await rpc(token,"SAVE",request.operationId,request.photoId,request.expectedVersion);
      if(!saved?.saveReceipt) throw new ApiError("INTERNAL_ERROR");return saved.saveReceipt;
    },
    /** Cancel an owned unsaved attempt; durable cleanup remains queued and the current photo is never removed here. */
    async cancel(token:string,input:unknown):Promise<ProfilePhotoAttempt>{
      const request=decisionRequest.parse(input);
      const cancelled=await rpc(token,"CANCEL",request.operationId,request.photoId,request.expectedVersion);
      if(!cancelled || cancelled.state!=="FAILED") throw new ApiError("INTERNAL_ERROR");return expose(cancelled);
    },
  };
}
