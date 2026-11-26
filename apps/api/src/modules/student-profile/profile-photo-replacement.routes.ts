import express,{type Request,type Response,type Router} from "express";
import {z} from "zod";
import {readBearerToken} from "../../middleware/require-auth.js";
import {ApiError} from "../../middleware/error-handler.js";
import {IMAGE_LIMITS} from "../documents/image-validation.js";
import type {RegistrationStorage} from "../documents/storage.js";
import {createProfilePhotoReplacementService} from "./profile-photo-replacement.js";

/**
 * Mount own photo upload/recovery/save/cancel endpoints with bounded raw image bodies.
 * @param router Existing no-store/global-rate-limited versioned router; services authenticate every operation.
 * @param injectedStorage Trusted test storage; production configuration is loaded only for actual provider I/O.
 * @returns Nothing; safe errors pass through central middleware. Uploads create no current photo until Save.
 * @remarks Two concurrent uploads, 5 MiB maximum, 30-second body deadline, no decompression or auto-replay.
 */
export function registerProfilePhotoReplacementRoutes(router:Router,injectedStorage?:RegistrationStorage):void{
  let storage=injectedStorage;let uploads=0;
  async function adapter(){
    if(!storage){
      const [{parseRegistrationStorageEnv},{createPrivateRegistrationStorage}]=await Promise.all([
        import("../../config/registration-storage-env.js"),import("../documents/storage.js")]);
      storage=createPrivateRegistrationStorage(parseRegistrationStorageEnv());
    }
    return storage;
  }
  const service=createProfilePhotoReplacementService({storage:{
    upload:async(key,image)=>(await adapter()).upload(key,image),remove:async key=>(await adapter()).remove(key),
    download:async key=>{const value=await adapter();if(!value.download) throw new ApiError("INTERNAL_ERROR");return value.download(key);},
  }});
  const empty=z.object({}).strict();const operation=z.object({operationId:z.string().uuid()}).strict();
  const raw=express.raw({type:["image/png","image/jpeg"],limit:IMAGE_LIMITS.maxBytes,inflate:false});
  function header(req:Request,name:string){
    if(req.rawHeaders.filter((value,index)=>index%2===0 && value.toLowerCase()===name).length!==1) throw new ApiError("VALIDATION_ERROR");
    const value=req.headers[name];if(typeof value!=="string") throw new ApiError("VALIDATION_ERROR");return value;
  }
  function bytes(req:Request,res:Response){
    return new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>{reject(new ApiError("INTERNAL_ERROR"));req.destroy();},30000);
      try{raw(req,res,error=>{clearTimeout(timer);error ? reject(error) : resolve();});}catch(error){clearTimeout(timer);reject(error);}
    });
  }
  function discard(req:Request):Promise<void>{
    if(req.readableEnded || req.destroyed) return Promise.resolve();
    return new Promise(resolve=>{
      let size=0;
      const done=()=>{clearTimeout(timer);req.off("data",data);req.off("end",done);req.off("close",done);req.off("error",done);resolve();};
      const data=(chunk:Buffer)=>{size+=chunk.length;if(size>IMAGE_LIMITS.maxBytes){done();req.destroy();}};
      const timer=setTimeout(()=>{done();req.destroy();},30000);
      req.on("data",data);req.once("end",done);req.once("close",done);req.once("error",done);req.resume();
    });
  }
  router.post("/student/profile/photo/upload",(req,res,next)=>{
    void(async()=>{
      empty.parse(req.query);const token=readBearerToken(req);
      const input=operation.parse({operationId:header(req,"x-photo-operation-id")});
      const mime=z.enum(["image/png","image/jpeg"]).parse(header(req,"content-type"));
      const extension=z.enum(["png","jpg","jpeg"]).parse(header(req,"x-file-extension"));
      const length=req.headers["content-length"];
      if((mime==="image/png")!==(extension==="png") || (req.headers["content-encoding"] && req.headers["content-encoding"]!=="identity") ||
        (length!==undefined && (!/^\d{1,10}$/.test(length) || Number(length)<IMAGE_LIMITS.minBytes || Number(length)>IMAGE_LIMITS.maxBytes))) throw new ApiError("UPLOAD_INVALID");
      if(uploads>=2){res.setHeader("Retry-After","2");await discard(req);throw new ApiError("RATE_LIMITED");}
      uploads++;
      try{
        // Match the existing Windows-safe absence upload boundary: drain rejected bodies without buffering.
        try{await service.authorize(token,input);}catch(error){await discard(req);throw error;}
        await bytes(req,res);if(!Buffer.isBuffer(req.body)) throw new ApiError("UPLOAD_INVALID");
        res.json(await service.upload(token,input,{bytes:req.body,mimeType:mime,fileName:`photo.${extension}`,
          ...(length===undefined ? {} : {declaredByteSize:Number(length)})}));
      }finally{uploads--;}
    })().catch(next);
  });
  router.get("/student/profile/photo/operations/:operationId",(req,res,next)=>{
    void(async()=>{empty.parse(req.query);const input=operation.parse(req.params);
      res.json({attempt:await service.status(readBearerToken(req),input.operationId)});
    })().catch(next);
  });
  for(const action of ["save","cancel"] as const){
    router.post(`/student/profile/photo/${action}`,(req,res,next)=>{
      void(async()=>{
        empty.parse(req.query);if(!req.is("application/json")) throw new ApiError("VALIDATION_ERROR");
        res.json(await service[action](readBearerToken(req),req.body));
      })().catch(next);
    });
  }
}
