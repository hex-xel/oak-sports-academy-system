import express,{type Request,type Response,type Router} from "express";
import { z } from "zod";
import { readBearerToken } from "../../middleware/require-auth.js";
import { ApiError } from "../../middleware/error-handler.js";
import { IMAGE_LIMITS } from "../documents/image-validation.js";
import type { RegistrationStorage } from "../documents/storage.js";
import { createRenewalReceiptService } from "./renewal-receipts.service.js";
/**
 * Mount renewal quote-bound raw upload/status/removal and own/Admin binary private views.
 * @param router Existing versioned no-store/quota/body/error router. @param injectedStorage Trusted backend/test adapter.
 * @returns Nothing. Safe failures pass to middleware; no payment, public key/URL or provider diagnostic is returned.
 * @remarks Authorize before buffering; max2 uploads/views,5MiB,30second raw-body deadline, no inflation/retry.
 */
export function registerRenewalReceiptRoutes(router:Router,injectedStorage?:RegistrationStorage):void{
 let storage=injectedStorage,uploads=0,views=0;
 async function getStorage():Promise<RegistrationStorage>{if(!storage){const [{parseRegistrationStorageEnv},{createPrivateRegistrationStorage}]=await Promise.all([import("../../config/registration-storage-env.js"),import("../documents/storage.js")]);storage=createPrivateRegistrationStorage(parseRegistrationStorageEnv());}return storage;}
 const service=createRenewalReceiptService({storage:{upload:async(key,image)=>(await getStorage()).upload(key,image),remove:async key=>(await getStorage()).remove(key),
 download:async key=>{const adapter=await getStorage();if(!adapter.download)throw new ApiError("INTERNAL_ERROR");return adapter.download(key);}}});
 const empty=z.object({}).strict(),uuid=z.string().uuid();const params=z.object({id:uuid,operationId:uuid}).strict();
  function header(req: Request, name: string): string {
    if (req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length !== 1) throw new ApiError("VALIDATION_ERROR");
    const value = req.headers[name]; if (typeof value !== "string") throw new ApiError("VALIDATION_ERROR"); return value;
  }
  const raw = express.raw({ type: ["image/png", "image/jpeg"], limit: IMAGE_LIMITS.maxBytes, inflate: false });
  function bytes(req: Request, res: Response) {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new ApiError("INTERNAL_ERROR")); req.destroy(); }, 30_000);
      raw(req, res, error => { clearTimeout(timer); error ? reject(error) : resolve(); });
    });
  }
  function discardRejectedBody(req: Request): Promise<void> {
    if (req.readableEnded || req.destroyed) return Promise.resolve();
    return new Promise(resolve => {
      let size = 0;
      const done = () => {
        clearTimeout(timer); req.off("data", data); req.off("end", done); req.off("close", done); req.off("error", done); resolve();
      };
      const data = (chunk: Buffer) => {
        size += chunk.length;
        if (size > IMAGE_LIMITS.maxBytes) { done(); req.destroy(); }
      };
      const timer = setTimeout(() => { done(); req.destroy(); }, 30_000);
      req.on("data", data); req.once("end", done); req.once("close", done); req.once("error", done); req.resume();
    });
  }

 router.post("/student/renewals/:id/receipt",(req,res,next)=>{void(async()=>{
  empty.parse(req.query);const checkoutId=uuid.parse(req.params.id),token=readBearerToken(req);
  const input={checkoutId,operationId:uuid.parse(header(req,"x-receipt-operation-id"))};
  const mime=z.enum(["image/png","image/jpeg"]).parse(header(req,"content-type")),extension=z.enum(["png","jpg","jpeg"]).parse(header(req,"x-file-extension"));
  if((mime==="image/png")!==(extension==="png")||(req.headers["content-encoding"]&&req.headers["content-encoding"]!=="identity"))throw new ApiError("UPLOAD_INVALID");
  const length=req.headers["content-length"];if(length!==undefined&&(!/^\d{1,10}$/.test(length)||Number(length)<IMAGE_LIMITS.minBytes||Number(length)>IMAGE_LIMITS.maxBytes))throw new ApiError("UPLOAD_INVALID");
  if(uploads>=2){res.setHeader("Retry-After","2");throw new ApiError("RATE_LIMITED");}uploads++;
  try{try{await service.authorize(token,input);}catch(error){await discardRejectedBody(req);throw error;}
   await bytes(req,res);if(!Buffer.isBuffer(req.body))throw new ApiError("UPLOAD_INVALID");
   res.json(await service.upload(token,input,{bytes:req.body,mimeType:mime,fileName:`receipt.${extension}`,...(length===undefined?{}:{declaredByteSize:Number(length)})}));
  }finally{uploads--;}
 })().catch(next);});
 router.get("/student/renewals/:id/receipt/operations/:operationId",(req,res,next)=>{void(async()=>{const input=params.parse(req.params);empty.parse(req.query);
  res.json(await service.status(readBearerToken(req),{checkoutId:input.id,operationId:input.operationId}));})().catch(next);});
 router.post("/student/renewals/:id/receipt/operations/:operationId/remove",(req,res,next)=>{void(async()=>{const input=params.parse(req.params);empty.parse(req.query);empty.parse(req.body);
  res.json(await service.remove(readBearerToken(req),{checkoutId:input.id,operationId:input.operationId}));})().catch(next);});
 for(const audience of ["student","admin"] as const)router.get(`/${audience}/renewals/receipts/:id/content`,(req,res,next)=>{void(async()=>{
  empty.parse(req.query);const id=uuid.parse(req.params.id),token=readBearerToken(req);if(views>=2){res.setHeader("Retry-After","2");throw new ApiError("RATE_LIMITED");}views++;
  try{const image=await service.content(token,id,audience==="admin"?"ADMIN":"STUDENT");res.setHeader("Content-Type",image.mimeType);res.setHeader("Content-Disposition","inline");res.setHeader("Cache-Control","no-store");res.status(200).send(image.bytes);}finally{views--;}
 })().catch(next);});
}
