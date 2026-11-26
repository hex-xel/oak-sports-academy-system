import { PERMISSIONS, type StudentFreeTrialResult } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { requireAuth } from "../../middleware/require-auth.js";

/** Returns the signed-in student's approved assessment, when one was recorded. */
export const getOwnFreeTrialResult = requireAuth(PERMISSIONS.SELF_READ, async ({ tx, user }) => {
  if (user.role !== "STUDENT" || user.status !== "ACTIVE") throw new ApiError("FORBIDDEN");
  const [row] = await tx.$queryRaw<{
    result: StudentFreeTrialResult["result"]; approvedAt: Date; enrolled: boolean;
  }[]>`
    SELECT r.result, a."approvedAt", a.status = 'ENROLLED' AS enrolled
    FROM public.free_trial_assessment_results r
    JOIN public.registration_applications a ON a.id = r.application_id
    WHERE a."currentUserId" = ${user.id}::uuid AND a.stage = 'SUBMITTED'
      AND a.status IN ('APPROVED', 'ENROLLED') AND a."approvedAt" IS NOT NULL
  `;
  const assessment: StudentFreeTrialResult | null = row ? {
    result: row.result, approvedAt: row.approvedAt.toISOString(), enrolled: row.enrolled,
    enrollmentDeadline: new Date(row.approvedAt.getTime() + 168 * 3_600_000).toISOString(),
  } : null;
  return { studentId: user.id, assessment };
}, { activity: "background" });
