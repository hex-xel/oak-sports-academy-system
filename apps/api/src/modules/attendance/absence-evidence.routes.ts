import express, { type Request, type Response, type Router } from "express";
import { z } from "zod";
import { readBearerToken } from "../../middleware/require-auth.js";
import { ApiError } from "../../middleware/error-handler.js";
import { IMAGE_LIMITS } from "../documents/image-validation.js";
import type { RegistrationStorage } from "../documents/storage.js";
import { createAbsenceEvidenceService } from "./absence-evidence.service.js";

/**
 * Mount own bounded absence-image upload/recovery/removal and authorized binary content routes.
 * @param router Existing no-store/rate-limited versioned router. @param injectedStorage Trusted test adapter only.
 * @returns Nothing. Safe errors go through central middleware; no provider URL or key reaches JSON.
 * @remarks Two in-flight uploads,5MiB,30-second body deadline, no decompression or automatic replay.
 * Service owns session/role/episode checks before buffering and after external I/O. Medical submission remains closed.
 */
export function registerAbsenceEvidenceRoutes(router: Router, injectedStorage?: RegistrationStorage): void {
  let storage = injectedStorage; let uploads = 0; let views = 0;
  async function getStorage(): Promise<RegistrationStorage> {
    if (!storage) {
      const [{ parseRegistrationStorageEnv }, { createPrivateRegistrationStorage }] = await Promise.all([
        import("../../config/registration-storage-env.js"), import("../documents/storage.js")]);
      storage = createPrivateRegistrationStorage(parseRegistrationStorageEnv());
    }
    return storage;
  }
  const service = createAbsenceEvidenceService({ storage: {
    upload: async (key, image) => (await getStorage()).upload(key, image),
    remove: async key => (await getStorage()).remove(key),
    download: async key => { const adapter = await getStorage(); if (!adapter.download) throw new ApiError("INTERNAL_ERROR"); return adapter.download(key); },
  } });
  const empty = z.object({}).strict(); const uuid = z.string().uuid();
  const version = z.string().regex(/^[1-9]\d{0,9}$/).transform(Number).pipe(z.number().int().max(2_147_483_647));
  const params = z.object({ id: uuid, operationId: uuid }).strict();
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
  router.post("/student/attendance/:id/evidence", (req, res, next) => {
    void (async () => {
      empty.parse(req.query); const attendanceId = uuid.parse(req.params.id); const token = readBearerToken(req);
      const input = { attendanceId, operationId: uuid.parse(header(req, "x-evidence-operation-id")),
        expectedAttendanceVersion: version.parse(header(req, "x-attendance-version")) };
      const mime = z.enum(["image/png", "image/jpeg"]).parse(header(req, "content-type"));
      const extension = z.enum(["png", "jpg", "jpeg"]).parse(header(req, "x-file-extension"));
      if ((mime === "image/png") !== (extension === "png") || (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity")) throw new ApiError("UPLOAD_INVALID");
      const length = req.headers["content-length"];
      if (length !== undefined && (!/^\d{1,10}$/.test(length) || Number(length) < IMAGE_LIMITS.minBytes || Number(length) > IMAGE_LIMITS.maxBytes)) throw new ApiError("UPLOAD_INVALID");
      if (uploads >= 2) { res.setHeader("Retry-After", "2"); throw new ApiError("RATE_LIMITED"); }
      uploads++;
      try {
        try { await service.authorize(token, input); }
        catch (failure) {
          // Owner observed Windows ECONNRESET when rejecting while the valid-sized image was still sending.
          // Drain without buffering/decoding/provider work before returning the original safe denial.
          await discardRejectedBody(req); throw failure;
        }
        await bytes(req, res);
        if (!Buffer.isBuffer(req.body)) throw new ApiError("UPLOAD_INVALID");
        const receipt = await service.upload(token, input, { bytes: req.body, mimeType: mime, fileName: `evidence.${extension}`,
          ...(length === undefined ? {} : { declaredByteSize: Number(length) }) });
        res.status(200).json(receipt);
      } finally { uploads--; }
    })().catch(next);
  });
  router.get("/student/attendance/:id/evidence/operations/:operationId", (req, res, next) => {
    void (async () => { const input = params.parse(req.params); const query = z.object({ version }).strict().parse(req.query);
      res.json(await service.status(readBearerToken(req), { attendanceId: input.id, operationId: input.operationId, expectedAttendanceVersion: query.version }));
    })().catch(next);
  });
  router.post("/student/attendance/:id/evidence/operations/:operationId/remove", (req, res, next) => {
    void (async () => { const input = params.parse(req.params); empty.parse(req.query);
      const body = z.object({ expectedAttendanceVersion: z.number().int().min(1).max(2_147_483_647) }).strict().parse(req.body);
      res.json(await service.remove(readBearerToken(req), { attendanceId: input.id, operationId: input.operationId, ...body }));
    })().catch(next);
  });
  for (const audience of ["student", "admin"] as const) {
    router.get(`/${audience}/attendance/evidence/:id/content`, (req, res, next) => {
      void (async () => { empty.parse(req.query); const id = uuid.parse(req.params.id);
        const token = readBearerToken(req);
        if (views >= 2) { res.setHeader("Retry-After", "2"); throw new ApiError("RATE_LIMITED"); }
        views++;
        try {
          const image = await service.content(token, id, audience === "admin" ? "ADMIN" : "STUDENT");
          res.setHeader("Content-Type", image.mimeType); res.setHeader("Content-Disposition", "inline"); res.setHeader("Cache-Control", "no-store");
          res.status(200).send(image.bytes);
        } finally { views--; }
      })().catch(next);
    });
  }
}
