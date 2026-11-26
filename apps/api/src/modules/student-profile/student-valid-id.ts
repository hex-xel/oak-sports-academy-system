import {createHash} from "node:crypto";
import type {PrismaClient} from "@prisma/client";
import type {Router} from "express";
import {z} from "zod";
import {withSession} from "../../lib/prisma.js";
import {readBearerToken} from "../../middleware/require-auth.js";
import {ApiError} from "../../middleware/error-handler.js";
import type {RegistrationStorage} from "../documents/storage.js";
const document=z.object({id:z.string().uuid(),key:z.string().min(1).max(255),mimeType:z.enum(["image/png","image/jpeg"]),
 byteSize:z.number().int().min(5120).max(5242880),checksum:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const snapshot=z.object({studentId:z.string().uuid(),applicationId:z.string().uuid(),idType:z.string().max(100),front:document.nullable(),back:document.nullable()}).strict();
const digest=(value:string|Buffer)=>createHash("sha256").update(value).digest("hex");

/** Own current-registration ID reads. Storage I/O occurs outside transactions and metadata is rechecked afterward; never accepts owner/key selectors. */
export function createStudentValidIdService(options:{storage:RegistrationStorage;client?:PrismaClient}) {
 async function lookup(token:string){
  return withSession(digest(token),async(tx,user)=>{
   if(user.role!=="STUDENT")throw new ApiError("FORBIDDEN");
   const rows=await tx.$queryRaw<Array<{value:unknown}>>`SELECT public.oak_student_valid_id() AS value`;
   if(rows.length!==1)throw new ApiError("INTERNAL_ERROR");
   if(rows[0]?.value===null)return null;
   const result=snapshot.safeParse(rows[0]?.value);
   if(!result.success||result.data.studentId!==user.id)throw new ApiError("INTERNAL_ERROR");
   return result.data;
  },options.client,"background");
 }
 return {
  /** Return only ID type and attached side availability; private document identifiers stay server-side. */
  async summary(token:string){const data=await lookup(token);return data?{studentId:data.studentId,idType:data.idType,front:!!data.front,back:!!data.back}:null;},
  /** Return checksum-verified own ID bytes, or null if that submitted side is missing. Rechecks ownership after storage access. */
  async content(token:string,side:"front"|"back"){
   const before=await lookup(token),file=before?.[side];if(!file)return null;
   if(!options.storage.download)throw new ApiError("INTERNAL_ERROR");
   let image:{bytes:Buffer;mimeType:"image/png"|"image/jpeg"};
   try{image=await options.storage.download(file.key);}catch{throw new ApiError("INTERNAL_ERROR");}
   const after=await lookup(token);
   if(!after||after.applicationId!==before?.applicationId||JSON.stringify(after[side])!==JSON.stringify(file)
    ||image.mimeType!==file.mimeType||image.bytes.length!==file.byteSize||digest(image.bytes)!==file.checksum)throw new ApiError("INTERNAL_ERROR");
   return image;
  }
 };
}

/** Mount view-only, authenticated own-ID endpoints with bounded concurrency and no public or signed URLs. */
export function registerStudentValidIdRoutes(router:Router,injectedStorage?:RegistrationStorage):void {
 let service:ReturnType<typeof createStudentValidIdService>|undefined,inFlight=0;
 async function getService(){if(!service){let storage=injectedStorage;if(!storage){const [{parseRegistrationStorageEnv},{createPrivateRegistrationStorage}]=await Promise.all([
  import("../../config/registration-storage-env.js"),import("../documents/storage.js")]);storage=createPrivateRegistrationStorage(parseRegistrationStorageEnv());}service=createStudentValidIdService({storage});}return service;}
 router.get("/student/profile/valid-id",(req,res,next)=>{void(async()=>{
  z.object({}).strict().parse(req.query);const token=readBearerToken(req);
  res.json({validId:await(await getService()).summary(token)});
 })().catch(next);});
 router.get("/student/profile/valid-id/:side",(req,res,next)=>{void(async()=>{
  z.object({}).strict().parse(req.query);const side=z.enum(["front","back"]).parse(req.params.side);const token=readBearerToken(req);
  if(inFlight>=2){res.setHeader("Retry-After","2");throw new ApiError("RATE_LIMITED");}inFlight++;
  try{const image=await(await getService()).content(token,side);res.setHeader("Cache-Control","no-store");if(!image){res.status(204).end();return;}
   res.setHeader("Content-Type",image.mimeType);res.setHeader("Content-Disposition","inline");res.send(image.bytes);
  }finally{inFlight--;}
 })().catch(next);});
}
