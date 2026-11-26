import type { Prisma } from "@prisma/client";
import type { StudentHomeSnapshot, StudentHomeUnsupported, StudentHomePaidPackage } from "@oak/shared";
import type { SessionIdentity } from "../../lib/prisma.js";
import { ApiError } from "../../middleware/error-handler.js";
import { z } from "zod";
import { getNextOwnSession } from "../scheduling/student-schedule.service.js";

/**
 * Evaluate recorded package validity at a trusted server instant, with an exclusive end.
 * @param start Recorded confirmation. @param end Recorded calendar-month end. @param now Trusted database clock.
 * @returns Active, expired or not-started; pure, no grant changes/session effects.
 */
export function packageStatusAt(start: Date, end: Date, now: Date): StudentHomePaidPackage["status"] {
  return now >= end ? "expired" : now < start ? "not-started" : "active";
}

/**
 * Project an approved Student's own submitted registration into a minimal Home view.
 * @param tx Restricted client in the transaction that verified the current session.
 * @param user Server-verified session identity; never a client-supplied user ID.
 * @returns Own confirmed package/balance, real next assigned class, unavailable unrelated sources and DB clock.
 * @throws ApiError/FORBIDDEN for non-Student identity; database errors propagate safely.
 * @remarks SELECT-only under existing own-row RLS. No entitlement, attendance, belt,
 * module completion or schedule is created. Missing records differ from a failed read.
 */
export async function getStudentHome(
  tx: Prisma.TransactionClient,
  user: SessionIdentity,
): Promise<StudentHomeSnapshot> {
  if (user.role !== "STUDENT") throw new ApiError("FORBIDDEN");
  const application = await tx.registrationApplication.findFirst({
    where: { currentUserId: user.id, stage: "SUBMITTED" },
    select: { studentType: true, profile: { select: { firstName: true } } },
  });
  const firstName = application?.profile?.firstName.trim();
  const greetingName = (firstName || user.displayName?.trim() || "Student").slice(0, 200);
  const rows = await tx.$queryRaw<Array<{ value: unknown }>>`SELECT public.oak_current_paid_package() AS value`;
  const count = z.number().int().min(0).max(2_147_483_647);
  const schema = z.object({ id: z.string().uuid(), startsAt: z.string().datetime(), endsAt: z.string().datetime(),
    totalSessions: count.min(10), usedSessions: count, offerCode: z.enum(["MODULE_1_GROUP", "EXPERIENCED_GROUP_UNIFORM", "EXPERIENCED_GROUP_NO_UNIFORM",
      "MODULE_1_GROUP_RENEWAL", "MODULE_2_GROUP_RENEWAL", "EXPERIENCED_GROUP_RENEWAL", "EXPERIENCED_ELITE_UNIFORM", "EXPERIENCED_ELITE_NO_UNIFORM", "EXPERIENCED_ELITE_RENEWAL"]),
    studentType: z.enum(["NEW_WHITE_BELT", "EXPERIENCED"]), amountDueCentavos: count.min(1), includesUniform: z.boolean(),
    paidSessions: z.literal(8), bonusSessions: z.literal(2), classMinutes: z.union([z.literal(60),z.literal(90)]), frequency: z.union([z.literal(2), z.literal(3)]),
    availability: z.enum(["weekday", "weekend"]), program: z.enum(["kyorugi", "poomsae", "mixed"]).nullable() }).strict()
    .refine(row => row.usedSessions <= row.totalSessions && row.endsAt > row.startsAt &&
      row.classMinutes === (row.offerCode.startsWith("EXPERIENCED_ELITE_") ? 60 : 90) &&
      (row.offerCode.startsWith("MODULE_") ? row.studentType === "NEW_WHITE_BELT" && row.program === null : row.studentType === "EXPERIENCED" && row.program !== null));
  if (rows.length !== 1) throw new ApiError("INTERNAL_ERROR");
  const parsed = rows[0]?.value === null ? null : schema.safeParse(rows[0]?.value);
  if (parsed && !parsed.success) throw new ApiError("INTERNAL_ERROR");
  const grant = parsed?.success ? parsed.data : null;
  const clocks = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
  const now = clocks[0]?.now;
  if (!now) throw new ApiError("INTERNAL_ERROR");
  let paid: StudentHomePaidPackage | null = null;
  if (grant) {
    const frozen = grant;
    if (grant.usedSessions < 0 || grant.usedSessions > grant.totalSessions ||
      frozen.paidSessions !== 8 || frozen.bonusSessions !== 2 || frozen.classMinutes !== (frozen.offerCode.startsWith("EXPERIENCED_ELITE_") ? 60 : 90) ||
      ![2, 3].includes(frozen.frequency) || !["weekday", "weekend"].includes(frozen.availability)) throw new ApiError("INTERNAL_ERROR");
    paid = { id: grant.id, offerCode: frozen.offerCode as StudentHomePaidPackage["offerCode"],
      studentType: frozen.studentType === "NEW_WHITE_BELT" ? "newly-white-belt" : "experienced",
      amountDueCentavos: frozen.amountDueCentavos, currency: "PHP", includesUniform: frozen.includesUniform,
      paidSessions: 8, bonusSessions: 2, classMinutes: frozen.classMinutes, frequency: frozen.frequency as 2 | 3,
      availability: frozen.availability as "weekday" | "weekend", program: frozen.program as StudentHomePaidPackage["program"],
      startsAt: grant.startsAt, endsAt: grant.endsAt, timezone: "Asia/Manila",
      status: packageStatusAt(new Date(grant.startsAt), new Date(grant.endsAt), now) };
  }
  const unsupported = (): StudentHomeUnsupported => ({ availability: "not-supported", value: null });
  const next = await getNextOwnSession(tx, now);
  return {
    student: {
      id: user.id, greetingName,
      // The confirmed current package describes today's training pathway; the
      // original registration classification remains immutable historical data.
      studentType: paid?.studentType ?? (application?.studentType === "NEW_WHITE_BELT" ? "newly-white-belt"
        : application?.studentType === "EXPERIENCED" ? "experienced" : null),
    },
    profileStatus: application?.profile ? "recorded" : "not-recorded",
    belt: { availability: "not-recorded", value: null },
    trainingPackage: paid ? { availability: "recorded", value: paid } : { availability: "not-recorded", value: null },
    sessionBalance: grant && paid ? { availability: "recorded", value: { packageId: grant.id,
      total: grant.totalSessions, used: grant.usedSessions, remaining: grant.totalSessions - grant.usedSessions } }
      : { availability: "not-recorded", value: null },
    moduleProgress: unsupported(), nextSession: next ? { availability: "recorded", value: next } : { availability: "not-recorded", value: null }, retrievedAt: now.toISOString(),
  };
}
