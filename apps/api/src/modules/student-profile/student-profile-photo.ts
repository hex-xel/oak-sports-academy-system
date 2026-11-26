import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { z } from "zod";
import { withSession } from "../../lib/prisma.js";
import { readBearerToken } from "../../middleware/require-auth.js";
import { ApiError } from "../../middleware/error-handler.js";
import type { RegistrationStorage } from "../documents/storage.js";

const metadata = z.object({ studentId: z.string().uuid(), id: z.string().uuid(), key: z.string().min(1).max(255),
  mimeType: z.enum(["image/png", "image/jpeg"]), byteSize: z.number().int().min(5120).max(5242880),
  checksum: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/**
 * Compose own-photo reads with bounded private storage access outside transactions.
 * @param options Trusted storage and optional restricted database test dependency.
 * @returns An owner-derived content reader; no target user/document/key is accepted from callers.
 * @throws Safe session, role, integrity or storage failures; null means no attached photo.
 * @remarks Checks current registration before and after I/O; no public/signed URL or disk copy.
 */
export function createStudentProfilePhotoService(options: { storage: RegistrationStorage; client?: PrismaClient }) {
  async function lookup(token: string) {
    return withSession(digest(token), async (tx, user) => {
      if (user.role !== "STUDENT") throw new ApiError("FORBIDDEN");
      const rows = await tx.$queryRaw<Array<{ photo: unknown }>>`SELECT public.oak_student_profile_photo() AS photo`;
      if (rows.length !== 1) throw new ApiError("INTERNAL_ERROR");
      if (rows[0]?.photo === null) return null;
      const result = metadata.safeParse(rows[0]?.photo);
      if (!result.success || result.data.studentId !== user.id) throw new ApiError("INTERNAL_ERROR");
      return result.data;
    }, options.client, "background");
  }
  return {
    /** Read the signed-in Student's verified photo bytes, or null for an account without one. */
    async content(token: string) {
      const photo = await lookup(token);
      if (!photo) return null;
      if (!options.storage.download) throw new ApiError("INTERNAL_ERROR");
      let image: { bytes: Buffer; mimeType: "image/png" | "image/jpeg" };
      try { image = await options.storage.download(photo.key); } catch { throw new ApiError("INTERNAL_ERROR"); }
      const current = await lookup(token);
      if (!current || current.id !== photo.id || current.key !== photo.key || current.checksum !== photo.checksum ||
        image.mimeType !== photo.mimeType || image.bytes.length !== photo.byteSize || digest(image.bytes) !== photo.checksum) {
        throw new ApiError("INTERNAL_ERROR");
      }
      return image;
    },
  };
}

/**
 * Mount the protected no-store own-photo content endpoint.
 * @param router Existing versioned router. @param injectedStorage Optional trusted test adapter.
 * @returns Nothing; current owner metadata is rechecked around private storage I/O.
 * @throws Request-time safe session/storage/integrity errors through central middleware.
 */
export function registerStudentProfilePhotoRoute(router: Router, injectedStorage?: RegistrationStorage): void {
  let service: ReturnType<typeof createStudentProfilePhotoService> | undefined;
  let inFlight = 0;
  router.get("/student/profile/photo", (req, res, next) => {
    void (async () => {
      z.object({}).strict().parse(req.query);
      const token = readBearerToken(req);
      if (inFlight >= 2) { res.setHeader("Retry-After", "2"); throw new ApiError("RATE_LIMITED"); }
      inFlight++;
      try {
        if (!service) {
          let storage=injectedStorage;
          if(!storage){
            const [{ parseRegistrationStorageEnv }, { createPrivateRegistrationStorage }] = await Promise.all([
              import("../../config/registration-storage-env.js"), import("../documents/storage.js"),
            ]);
            storage=createPrivateRegistrationStorage(parseRegistrationStorageEnv());
          }
          service = createStudentProfilePhotoService({ storage });
        }
        const image = await service.content(token);
        res.setHeader("Cache-Control", "no-store");
        if (!image) { res.status(204).end(); return; }
        res.setHeader("Content-Type", image.mimeType); res.setHeader("Content-Disposition", "inline");
        res.status(200).send(image.bytes);
      } finally { inFlight--; }
    })().catch(next);
  });
}
