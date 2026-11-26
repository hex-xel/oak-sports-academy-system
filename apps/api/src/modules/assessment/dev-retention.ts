import { createHash } from "node:crypto";
import type { RequestHandler } from "express";
import { PERMISSIONS } from "@oak/shared";
import { z } from "zod";
import { parseRegistrationStorageEnv } from "../../config/registration-storage-env.js";
import { withSession } from "../../lib/prisma.js";
import { ApiError } from "../../middleware/error-handler.js";
import { requireAuth } from "../../middleware/require-auth.js";
import { appendAudit } from "../audit/audit.service.js";
import { readAdminToken } from "../auth/admin-auth.controller.js";
import { createPrivateRegistrationStorage } from "../documents/storage.js";

type CleanupResult = { status: "pending" | "complete" };

function enabled(): boolean {
  return process.env.NODE_ENV === "development" && process.env.DEV_RETENTION_CLEANUP_ENABLED === "true";
}

/** Lists marked fixture cases through the administrator-only development route. */
export const listDevRetentionCases: RequestHandler = (req, res, next) => {
  if (!enabled()) { res.sendStatus(404); return; }
  requireAuth(PERMISSIONS.STUDENTS_MANAGE, async ({ tx }) => ({
    cases: await tx.$queryRaw`SELECT * FROM public.oak_list_dev_retention_cases()`,
  }), { readToken: readAdminToken })(req, res, next);
};

/** Claims one fixture, deletes its private objects after commit and completes database cleanup. */
export const cleanDevRetentionCase: RequestHandler = (req, res, next) => {
  if (!enabled()) { res.sendStatus(404); return; }
  const input = z.object({ caseId: z.string().uuid(), confirmed: z.literal(true) }).strict().safeParse(req.body);
  if (!input.success) { next(new ApiError("VALIDATION_ERROR")); return; }
  const { caseId } = input.data;
  let keys: string[] = [];
  requireAuth<CleanupResult>(PERMISSIONS.STUDENTS_MANAGE, async ({ tx }) => {
    const [claim] = await tx.$queryRaw<{ accepted: boolean; files: unknown }[]>`
      SELECT * FROM public.oak_dev_retention_claim(${caseId}::uuid)
    `;
    if (!claim?.accepted) throw new ApiError("REGISTRATION_CONFLICT");
    keys = z.array(z.string()).max(20).parse(claim.files);
    return { status: "pending" };
  }, {
    activity: "interactive",
    readToken: readAdminToken,
    afterCommit: async result => {
      try {
        if (keys.length) {
          const storage = createPrivateRegistrationStorage(parseRegistrationStorageEnv());
          for (const key of keys) await storage.remove(key);
        }
        const hash = createHash("sha256").update(readAdminToken(req)).digest("hex");
        return await withSession(hash, async (tx, actor) => {
          if (actor.role !== "ADMIN") throw new ApiError("FORBIDDEN");
          const [row] = await tx.$queryRaw<{ outcome: string }[]>`
            SELECT public.oak_dev_retention_finish(${caseId}::uuid) AS outcome
          `;
          if (row?.outcome !== "complete" && row?.outcome !== "already") return result;
          if (row.outcome === "complete") await appendAudit(tx, {
            userId: actor.id, action: "DEV_RETENTION_CLEANUP_COMPLETED",
            targetEntity: "DevRetentionCase", targetId: caseId,
            payload: { reason: "enrollment-expired", result: "complete" },
          });
          return { status: "complete" };
        });
      } catch {
        return result;
      }
    },
  })(req, res, next);
};
