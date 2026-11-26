import {mkdir, readFile, writeFile, unlink, stat} from "node:fs/promises";
import {resolve, dirname} from "node:path";
import {fileURLToPath} from "node:url";
import {createHmac, timingSafeEqual} from "node:crypto";
import type {RegistrationStorage} from "./storage.js";
import {IMAGE_LIMITS} from "./image-validation.js";
import {ApiError} from "../../middleware/error-handler.js";

const root=fileURLToPath(new URL("../../../../../output/offline-defense/storage/",import.meta.url));
const uuid="[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const pattern=new RegExp(`^(?:absence/)?${uuid}/${uuid}\\.(png|jpg)$`);
function keyPath(key:string):string {
  if(!pattern.test(key)) throw new ApiError("INTERNAL_ERROR");
  return resolve(root,...key.split("/"));
}
function secret():string {
  if(process.env.OAK_OFFLINE!=="1" || process.env.NODE_ENV!=="development" || !/^[a-f0-9]{64}$/.test(process.env.OFFLINE_STORAGE_KEY??""))
    throw new Error("Offline storage requires isolated development configuration.");
  return process.env.OFFLINE_STORAGE_KEY!;
}
function signature(value:string):Buffer {return createHmac("sha256",secret()).update(value).digest();}

/** Construct private defense-only file storage. Validated keys are confined to ignored local output; no overwrite or public listing. */
export function createLocalRegistrationStorage():RegistrationStorage {
  secret();
  return {
    async upload(key,image){
      const path=keyPath(key);
      if(image.bytes.length!==image.byteSize || image.byteSize<IMAGE_LIMITS.minBytes || image.byteSize>IMAGE_LIMITS.maxBytes
        || !key.endsWith(image.mimeType==="image/png"?".png":".jpg")) throw new ApiError("INTERNAL_ERROR");
      await mkdir(dirname(path),{recursive:true});
      await writeFile(path,image.bytes,{flag:"wx",mode:0o600});
    },
    async remove(key){try{await unlink(keyPath(key));}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}},
    async download(key){
      const path=keyPath(key);
      const metadata=await stat(path);
      if(!metadata.isFile()||metadata.size<IMAGE_LIMITS.minBytes||metadata.size>IMAGE_LIMITS.maxBytes)throw new ApiError("INTERNAL_ERROR");
      const bytes=await readFile(path);
      if(bytes.length>IMAGE_LIMITS.maxBytes)throw new ApiError("INTERNAL_ERROR");
      return {bytes,mimeType:key.endsWith(".png")?"image/png":"image/jpeg"};
    },
    async createSignedUrl(key,seconds=60){
      keyPath(key);
      if(!Number.isInteger(seconds)||seconds<1||seconds>300)throw new ApiError("INTERNAL_ERROR");
      const payload=Buffer.from(JSON.stringify({key,expires:Date.now()+seconds*1000})).toString("base64url");
      return `http://127.0.0.1:4000/api/v1/offline-document?token=${payload}.${signature(payload).toString("hex")}`;
    }
  };
}

/** Validate an expiring server-issued capability before reading private bytes. Throws on malformed/expired tokens; no DB access. */
export async function readLocalSignedDocument(token:unknown):Promise<{bytes:Buffer;mimeType:string}> {
  secret();
  if(typeof token!=="string" || token.length>1000)throw new ApiError("INTERNAL_ERROR");
  const [payload,mac,...rest]=token.split(".");
  if(!payload||!mac||rest.length||!/^[a-f0-9]{64}$/.test(mac)||!timingSafeEqual(signature(payload),Buffer.from(mac,"hex")))throw new ApiError("INTERNAL_ERROR");
  const data:unknown=JSON.parse(Buffer.from(payload,"base64url").toString());
  if(!data||typeof data!=="object"||!("key" in data)||!("expires" in data)||typeof data.key!=="string"||typeof data.expires!=="number"
    ||data.expires<Date.now()||data.expires>Date.now()+300_000)throw new ApiError("INTERNAL_ERROR");
  return createLocalRegistrationStorage().download!(data.key);
}
