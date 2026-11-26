import type { Router } from "express";
import { Prisma } from "@prisma/client";
import { PERMISSIONS } from "@oak/shared";
import { z } from "zod";
import { ApiError } from "../../middleware/error-handler.js";

const querySchema = z.object({
  kind: z.enum(["TRIAL", "RESULT", "PAYMENT", "ENROLLMENT_REMINDER"]).optional(),
  state: z.enum(["PENDING", "SENT", "FAILED"]).optional(),
  cursor: z.string().regex(/^[\w-]{1,256}$/).optional(),
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).transform(Number).optional(),
}).strict();
const cursorSchema = z.tuple([z.string().datetime(), z.string().uuid(),
  z.enum(["TRIAL", "RESULT", "PAYMENT", "ENROLLMENT_REMINDER"])]);

/**
 * Mount the Admin delivery feed under both source permissions.
 * @param router Versioned API router with the shared error handler and no-store policy.
 * @returns Nothing. Requests perform bounded read-only database work.
 */
export function registerAdminDeliveryRoutes(router: Router): void {
  router.get("/admin/notifications/deliveries", (req, res, next) => {
    void import("../../middleware/require-auth.js").then(({ requireAuth }) =>
      requireAuth(PERMISSIONS.STUDENTS_MANAGE | PERMISSIONS.PAYMENTS_MANAGE, async ({ tx, user }) => {
        if (user.role !== "ADMIN") throw new ApiError("FORBIDDEN");
        const query = querySchema.parse(req.query);
        const limit = query.limit ?? 20;
        let cursor: z.infer<typeof cursorSchema> | undefined;
        if (query.cursor) {
          try { cursor = cursorSchema.parse(JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8"))); }
          catch { throw new ApiError("VALIDATION_ERROR"); }
        }
        const rows = await tx.$queryRaw<Array<{
          id: string; sourceId: string; kind: string; state: string; createdAt: Date;
        }>>`SELECT * FROM public.oak_admin_delivery_history(
          ${cursor?.[0] ?? null}::timestamptz, ${cursor?.[1] ?? null}::uuid,
          ${cursor?.[2] ?? null}::text, ${limit}::integer,
          ${query.kind ?? null}::text, ${query.state ?? null}::text)
          ORDER BY "createdAt" DESC, id DESC, kind DESC`;
        const items = rows.slice(0, limit);
        const last = items.at(-1);
        return { items, nextCursor: last && rows.length > limit
          ? Buffer.from(JSON.stringify([last.createdAt.toISOString(), last.id, last.kind])).toString("base64url")
          : null };
      })(req, res, (error?: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError) {
          const state = error.meta?.["code"];
          console.warn("[admin delivery history DB]", error.code,
            typeof state === "string" && /^[0-9A-Z]{5}$/.test(state) ? state : "");
        } else if (error && !(error instanceof ApiError) && !(error instanceof z.ZodError)) {
          console.warn("[admin delivery history DB] unexpected error");
        }
        next(error);
      }),
    ).catch(next);
  });
}
