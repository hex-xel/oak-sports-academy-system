import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { ApiError, SessionContextError } from "../../middleware/error-handler.js";

const uuid = z.string().uuid();
const instant = z.string().datetime({ precision: 3 });
/** Strict owner-derived decision-feed query; clients cannot select another Student. */
export const attendanceNotificationsQuery = z.object({ cursor: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  activity: z.enum(["background", "interactive"]).default("background") }).strict();
const notification = z.object({ id: uuid, requestId: uuid, attendanceId: uuid, createdAt: instant, startsAt: instant,
  trainingKind: z.enum(["module-1-group", "module-2-group", "experienced-group", "experienced-elite"]), program: z.enum(["kyorugi", "poomsae", "mixed"]).nullable(),
  decision: z.enum(["ApproveMedical", "Reject"]), reason: z.string().min(1).max(300), historical: z.boolean() }).strict();
const page = z.object({ studentId: uuid, retrievedAt: instant, items: z.array(notification).max(50), nextCursor: uuid.nullable() }).strict();

/**
 * Read bounded recorded reason decisions through the existing session-derived SQL boundary.
 * @param tx Verified Student transaction. @param input Cursor, limit and activity only.
 * @returns Own decisions including safe review notes, excluding evidence and medical explanations.
 * @throws Safe validation/conflict/integrity errors; SQL independently rejects non-Students.
 * @remarks Read-only; no notifications or decisions are fabricated or persisted on reads.
 */
export async function listAttendanceNotifications(tx: Prisma.TransactionClient, input: unknown) {
  const query = attendanceNotificationsQuery.parse(input);
  const rows = await tx.$queryRaw<Array<{ outcome: string; payload: unknown }>>`
    SELECT * FROM public.oak_attendance_student_notifications(${query.cursor ?? null}::uuid,${query.limit}::integer)`
    .catch((error: unknown): never => {
      const code = (error as { meta?: { code?: string } } | null)?.meta?.code;
      if (code === "42501") throw new ApiError("FORBIDDEN");
      if (code === "28000") throw new SessionContextError();
      throw error;
    });
  const row = rows[0];
  if (rows.length !== 1 || !row) throw new ApiError("INTERNAL_ERROR");
  if (row.outcome === "CONFLICT") throw new ApiError("ATTENDANCE_CONFLICT");
  if (row.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
  const value = page.safeParse(row.payload);
  if (row.outcome !== "OK" || !value.success || value.data.items.length > query.limit ||
    new Set(value.data.items.map(item => item.id)).size !== value.data.items.length ||
    (value.data.nextCursor !== null && value.data.nextCursor !== value.data.items.at(-1)?.id)) throw new ApiError("INTERNAL_ERROR");
  return value.data;
}
