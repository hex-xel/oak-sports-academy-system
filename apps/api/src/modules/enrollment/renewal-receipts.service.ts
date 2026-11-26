import { createHash } from "node:crypto";
import { Prisma,type PrismaClient } from "@prisma/client";
import { z } from "zod";
import type { RenewalReceiptStatus } from "@oak/shared";
import { withSession } from "../../lib/prisma.js";
import { ApiError,SessionContextError } from "../../middleware/error-handler.js";
import { appendAudit } from "../audit/audit.service.js";
import { validateRegistrationImage,type ImageInput } from "../documents/image-validation.js";
import type { RegistrationStorage } from "../documents/storage.js";
const uuid=z.string().uuid().transform(v=>v.toLowerCase());
const identity=z.object({checkoutId:uuid,operationId:uuid}).strict();
/** Checkout-bound original upload operation; owner/key/amount are derived from the verified server source. */
export type RenewalReceiptIntent=z.infer<typeof identity>;
const internal=z.object({outcome:z.enum(["OK","READY","CONFLICT"]),id:uuid.optional(),key:z.string().optional(),
 state:z.enum(["PENDING","READY","FAILED"]).optional(),cleanupPending:z.boolean().optional(),usable:z.boolean().optional(),
 mimeType:z.enum(["image/png","image/jpeg"]).optional(),byteSize:z.number().int().min(5120).max(5242880).optional(),checksum:z.string().regex(/^[0-9a-f]{64}$/).optional(),
 createdAt:z.string().datetime({precision:3}).optional(),changed:z.boolean().optional(),retryAfterSeconds:z.number().int().min(0).max(120).optional()}).strict();
type Internal=z.infer<typeof internal>;
const digest=(value:string|Buffer)=>createHash("sha256").update(value).digest("hex");
function result(value:unknown):Internal{const parsed=internal.safeParse(value);if(!parsed.success)throw new ApiError("INTERNAL_ERROR");if(parsed.data.outcome==="CONFLICT")throw new ApiError("ENROLLMENT_CONFLICT");return parsed.data;}
function safeFailure(error:unknown):never{
 if(error instanceof Prisma.PrismaClientKnownRequestError&&error.code==="P2010"){
  const c=error.meta?.["code"];if(c==="28000")throw new SessionContextError();if(c==="42501")throw new ApiError("FORBIDDEN");
  if(["40001","40P01","55P03","23505","23514"].includes(String(c)))throw new ApiError("ENROLLMENT_CONFLICT");if(c==="22023")throw new ApiError("VALIDATION_ERROR");
 }throw error;
}
function publicState(row:Internal,checkoutId:string):RenewalReceiptStatus{
 if(!row.id||!row.state||!row.mimeType||!row.createdAt||typeof row.usable!=="boolean"||row.retryAfterSeconds===undefined)throw new ApiError("INTERNAL_ERROR");
 return {id:row.id,checkoutId,state:row.cleanupPending?"CleanupPending":row.state==="READY"?"Ready":row.state==="PENDING"?"Uploading":"Failed",
  mimeType:row.mimeType,createdAt:row.createdAt,usable:row.usable,retryAfterSeconds:row.retryAfterSeconds};
}
/**
 * Compose renewal-only staging with existing complete image validation/private Storage outside short DB transactions.
 * @param options Trusted Storage adapter and optional guarded test client; never selected by request data.
 * @returns Own authorize/upload/status/remove and own/Admin binary-content methods. No payment/activation/spending.
 * @throws Safe auth/validation/conflict/upload/provider errors. Tombstones and cleanup deadline preserve unknown/late upload evidence; no automatic upload retry.
 */
export function createRenewalReceiptService(options:{storage:RegistrationStorage;client?:PrismaClient}){
 async function stage(token:string,input:RenewalReceiptIntent,mode:string,metadata:unknown=null):Promise<Internal>{
  const request=identity.parse(input);
  try{return await withSession(digest(token),async(tx,user)=>{
   if(user.role!=="STUDENT")throw new ApiError("FORBIDDEN");
   const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_renewal_receipt_stage(${mode}::text,${request.operationId}::uuid,${request.checkoutId}::uuid,${metadata===null?null:JSON.stringify(metadata)}::jsonb) AS value`;
   if(rows.length!==1)throw new ApiError("INTERNAL_ERROR");const r=result(rows[0]?.value);
   if(r.changed&&(mode==="ready"||mode==="cleanup"))await appendAudit(tx,{userId:user.id,action:mode==="ready"?"RENEWAL_RECEIPT_READY":"RENEWAL_RECEIPT_REMOVED",targetEntity:"PaymentReceipt",targetId:r.id!,payload:{}});
   return r;
  },options.client,mode==="ready"||mode==="cleanup"?"interactive":"background");}catch(error){return safeFailure(error);}
 }
 async function clean(token:string,intent:RenewalReceiptIntent,mode:"cleanup"|"abort"){
  const row=await stage(token,intent,mode);if(!row.key||!row.id)throw new ApiError("INTERNAL_ERROR");
  try{await options.storage.remove(row.key);}catch{throw new ApiError("INTERNAL_ERROR");}
  return publicState(await stage(token,intent,"cleaned"),intent.checkoutId);
 }
 async function view(token:string,receiptId:string,audience:"STUDENT"|"ADMIN",audit:boolean):Promise<Internal>{
  const id=uuid.parse(receiptId);
  try{return await withSession(digest(token),async(tx,user)=>{
   if(user.role!==audience)throw new ApiError("FORBIDDEN");
   const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_renewal_receipt_view(${id}::uuid,${audience}::text) AS value`;
   if(rows.length!==1)throw new ApiError("INTERNAL_ERROR");const r=result(rows[0]?.value);
   if(audit)await appendAudit(tx,{userId:user.id,action:"RENEWAL_RECEIPT_VIEWED",targetEntity:"PaymentReceipt",targetId:id,payload:{}});return r;
  },options.client);}catch(error){return safeFailure(error);}
 }
 return {
 /** Verify current own quote/operation before buffering or provider I/O; no idle renewal. Safe errors reject stale/foreign intent. */
 authorize:(token:string,input:RenewalReceiptIntent)=>stage(token,input,"authorize").then(()=>undefined),
 /** Read original physical state and current usability; no keys/checksums/provider URLs escape and no upload is replayed. */
 status:async(token:string,input:RenewalReceiptIntent)=>{const intent=identity.parse(input);return publicState(await stage(token,intent,"status"),intent.checkoutId);},
 /** Retire only unattached own renewal evidence; exact deletion can be retried after the durable120second quiescence window. */
 remove:(token:string,input:RenewalReceiptIntent)=>clean(token,identity.parse(input),"cleanup"),
 /** Validate then stage/upload/ack once. Replays compare the decoded immutable metadata; unknown Ready results are never compensated. */
 async upload(token:string,input:RenewalReceiptIntent,content:ImageInput):Promise<{receiptId:string;state:"Ready"}>{
  const intent=identity.parse(input);await stage(token,intent,"authorize");const image=await validateRegistrationImage(content);
  const metadata={mimeType:image.mimeType,byteSize:image.byteSize,width:image.width,height:image.height,checksum:image.checksum};
  const prepared=await stage(token,intent,"prepare",metadata);if(!prepared.id||!prepared.key)throw new ApiError("INTERNAL_ERROR");
  const receipt={receiptId:prepared.id,state:"Ready" as const};if(prepared.outcome==="READY")return receipt;
  try{await options.storage.upload(prepared.key,image);const ready=await stage(token,intent,"ready",metadata);if(ready.id!==prepared.id||ready.state!=="READY")throw new ApiError("INTERNAL_ERROR");return receipt;}
  catch(error){
   // A committed Ready transaction can lose its response. Only the original non-Ready intent may be retired automatically.
   try{const saved=await stage(token,intent,"status");if(saved.id===prepared.id&&saved.state==="READY"&&!saved.cleanupPending)return receipt;
    await clean(token,intent,"abort");}catch{/* Failed tombstone retains the exact cleanup target for explicit recovery. */}
   if(error instanceof ApiError)throw error;throw new ApiError("INTERNAL_ERROR");
  }
 },
 /** Authorize/audit, download bounded private bytes, then reauthorize and compare immutable MIME/length/hash before returning content. No signed URLs. */
 async content(token:string,receiptId:string,audience:"STUDENT"|"ADMIN"){
  const before=await view(token,receiptId,audience,true);if(!before.key||!options.storage.download)throw new ApiError("INTERNAL_ERROR");
  let image:{bytes:Buffer;mimeType:"image/png"|"image/jpeg"};try{image=await options.storage.download(before.key);}catch{throw new ApiError("INTERNAL_ERROR");}
  const after=await view(token,receiptId,audience,false);
  if(before.key!==after.key||image.mimeType!==before.mimeType||image.bytes.length!==before.byteSize||digest(image.bytes)!==before.checksum)throw new ApiError("INTERNAL_ERROR");return image;
 },
 };
}
