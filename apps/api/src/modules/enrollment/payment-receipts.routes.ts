import express, { type Router, type Request, type Response } from "express";
import { z } from "zod";
import { ApiError } from "../../middleware/error-handler.js";
import { readBearerToken, requireAuth } from "../../middleware/require-auth.js";
import { PERMISSIONS } from "@oak/shared";
import { IMAGE_LIMITS } from "../documents/image-validation.js";
import type { RegistrationStorage } from "../documents/storage.js";
import { readPaymentReceiptContent, createPaymentReceiptService, getPaymentReceiptKey } from "./payment-receipts.service.js";

/**
 * Mount authenticated bounded raw upload and own-Student/Admin private image views.
 * @param router Existing versioned router. @param injectedStorage Trusted test/production adapter only.
 * @returns Nothing. @throws Safe middleware failures; no public Storage paths are exposed.
 * @remarks Authorizes before buffering; max2 in-flight uploads,5MiB,30s body deadline, no inflation/retry.
 * View signing runs after the authorization/audit transaction commits, with60-second validity.
 */
export function registerPaymentReceiptRoutes(router: Router, injectedStorage?: RegistrationStorage): void {
  let storage: RegistrationStorage | undefined = injectedStorage; let uploads = 0;
  async function getStorage() {
    if (!storage) {
      const [{ parseRegistrationStorageEnv }, { createPrivateRegistrationStorage }] = await Promise.all([
        import("../../config/registration-storage-env.js"), import("../documents/storage.js")]);
      storage = createPrivateRegistrationStorage(parseRegistrationStorageEnv());
    }
    return storage;
  }
  const service = createPaymentReceiptService({ storage: {
    upload: async (key, image) => (await getStorage()).upload(key, image),
    remove: async key => (await getStorage()).remove(key),
  } });
  let contentViews=0;
  for (const audience of ["student", "admin"] as const) {
    router.get(`/${audience}/payments/:id/receipt/content`,(req,res,next)=>{void(async()=>{
      z.object({}).strict().parse(req.query);const id=z.string().uuid().parse(req.params.id),token=readBearerToken(req);
      if(contentViews>=2){res.setHeader("Retry-After","2");throw new ApiError("RATE_LIMITED");}contentViews++;
      try{const image=await readPaymentReceiptContent(token,id,audience==="admin"?"ADMIN":"STUDENT",await getStorage());
       res.setHeader("Cache-Control","no-store");if(!image){res.status(204).end();return;}
       res.setHeader("Content-Type",image.mimeType);res.setHeader("Content-Disposition","inline");res.send(image.bytes);
      }finally{contentViews--;}
    })().catch(next);});
    router.get(`/${audience}/payments/:id/receipt`, (req, res, next) => {
      try {
        z.object({}).strict().parse(req.query); const id = z.string().uuid().parse(req.params.id);
        const handler = requireAuth<{ key?: string | null; available?: boolean; url?: string; expiresAt?: string }>(audience === "admin" ? PERMISSIONS.PAYMENTS_MANAGE : PERMISSIONS.SELF_READ,
          async ({ tx }) => ({ key: await getPaymentReceiptKey(tx, id, audience === "admin" ? "ADMIN" : "STUDENT") }),
          { afterCommit: async value => {
            if (!value.key) return { available: false };
            const adapter = await getStorage(); if (!adapter.createSignedUrl) throw new ApiError("INTERNAL_ERROR");
            const expiresAt = new Date(Date.now() + 60_000).toISOString();
            return { available: true, url: await adapter.createSignedUrl(value.key, 60), expiresAt };
          } });
        handler(req, res, next);
      } catch (failure) { next(failure); }
    });
  }
  const raw = express.raw({ type: ["image/png", "image/jpeg"], limit: IMAGE_LIMITS.maxBytes, inflate: false });
  const header = (req: Request, name: string) => {
    if (req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length !== 1) throw new ApiError("VALIDATION_ERROR");
    const value = req.headers[name]; if (typeof value !== "string") throw new ApiError("VALIDATION_ERROR"); return value;
  };
  function bytes(req: Request, res: Response) {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new ApiError("INTERNAL_ERROR")); req.destroy(); }, 30_000);
      raw(req, res, error => { clearTimeout(timer); error ? reject(error) : resolve(); });
    });
  }
  router.put("/student/payment-receipts", (req, res, next) => {
    void (async () => {
      z.object({}).strict().parse(req.query); const token = readBearerToken(req);
      const input = z.object({ operationId: z.string().uuid(), checkoutId: z.string().uuid() }).parse({
        operationId: header(req, "x-receipt-operation-id"), checkoutId: header(req, "x-checkout-id") });
      const mime = z.enum(["image/png", "image/jpeg"]).parse(header(req, "content-type"));
      const extension = z.enum(["png", "jpg", "jpeg"]).parse(header(req, "x-file-extension"));
      if ((mime === "image/png") !== (extension === "png") || (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity")) throw new ApiError("UPLOAD_INVALID");
      const length = req.headers["content-length"];
      if (length !== undefined && !/^\d{1,10}$/.test(length)) throw new ApiError("VALIDATION_ERROR");
      if (uploads >= 2) { res.setHeader("Retry-After", "2"); throw new ApiError("RATE_LIMITED"); }
      uploads++;
      try {
        await service.authorize(token, input); await bytes(req, res);
        if (!Buffer.isBuffer(req.body)) throw new ApiError("UPLOAD_INVALID");
        const receipt = await service.upload(token, input, { bytes: req.body, mimeType: mime, fileName: `receipt.${extension}`,
          ...(length === undefined ? {} : { declaredByteSize: Number(length) }) });
        res.status(200).json(receipt);
      } finally { uploads--; }
    })().catch(next);
  });
}
