import type { RequestHandler, Router } from "express";
import { z } from "zod";
import { PERMISSIONS, type AdminStudentPage } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";

const id = z.string().uuid();
const studentType = z.enum(["NEW_WHITE_BELT", "EXPERIENCED"]);
const detailQuery = z.object({}).strict();
const listQuery = z.object({
  cursor: id.optional(),
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).transform(Number).optional(),
  search: z.string().trim().min(1).max(80).optional(),
  type: studentType.optional(),
}).strict();
const directoryPage = z.object({
  items: z.array(z.object({
    studentId: id, registrationId: id, name: z.string().min(1).max(220), studentType,
    belt: z.literal("Yellow Belt").nullable(), promotedAt: z.string().datetime().nullable(),
    package: z.object({
      offerCode: z.string().min(1).max(80), remainingSessions: z.number().int().nonnegative(),
      status: z.enum(["active", "expired", "not-started"]),
    }).strict().nullable(),
  }).strict()).max(50),
  nextCursor: id.nullable(),
}).strict() satisfies z.ZodType<AdminStudentPage>;

/**
 * Registers bounded, no-store GET routes for enrolled Student directory data.
 * @param router Versioned API router with the shared auth and error boundary.
 * @returns Nothing. The routes perform read-only queries in a verified Admin session.
 * @throws Request-time validation and access errors via the shared handler.
 */
export function registerAdminStudentsRoutes(router: Router): void {
  function route(detail: boolean): RequestHandler {
    return (req, res, next) => {
      void import("../../middleware/require-auth.js").then(({ requireAuth }) =>
        requireAuth(PERMISSIONS.STUDENTS_MANAGE, async ({ tx, user }) => {
          if (user.role !== "ADMIN") throw new ApiError("FORBIDDEN");
          const studentId = detail ? id.parse(req.params["studentId"]) : null;
          if (detail) detailQuery.parse(req.query);
          const query = listQuery.parse(detail ? {} : req.query);
          const [row] = await tx.$queryRaw<Array<{ value: unknown }>>`
            SELECT public.oak_admin_students(${studentId}::uuid, ${query.cursor ?? null}::uuid,
              ${detail ? 1 : query.limit ?? 20}::integer, ${query.search ?? null}::text, ${query.type ?? null}::text) AS value
          `;
          const page = directoryPage.safeParse(row?.value);
          if (!page.success) throw new ApiError("INTERNAL_ERROR");
          return detail ? { student: page.data.items[0] ?? null } : page.data;
        })(req, res, next),
      ).catch(next);
    };
  }
  router.get("/admin/students", route(false));
  router.get("/admin/students/:studentId", route(true));
}
