import { z } from "zod";

/**
 * Valid registration status values matching the Prisma enum.
 */
export const registrationStatusEnum = z.enum([
  "NEW",
  "FREE_TRIAL_SCHEDULED",
  "APPROVED",
  "REJECTED",
  "ENROLLED",
]);

/**
 * Valid query string parameters for GET /admin/registrations.
 * Bounded limit (1-50, default 20) and optional search/status/cursor filters.
 */
export const listRegistrationsQuerySchema = z.object({
  search: z.string().trim().max(100).optional(),
  status: registrationStatusEnum.optional(),
  trialQueue: z.enum(["upcoming", "waiting_result"]).optional(),
  enrollmentQueue: z.literal("expired").optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
}).strict();

export type ListRegistrationsQuery = z.infer<typeof listRegistrationsQuerySchema>;

/**
 * Route parameters for targeting an individual registration application.
 */
export const registrationParamsSchema = z.object({
  id: z.string().uuid(),
}).strict();

export type RegistrationParams = z.infer<typeof registrationParamsSchema>;

/**
 * Route parameters for accessing a specific private document of an application.
 */
export const registrationDocumentParamsSchema = z.object({
  id: z.string().uuid(),
  documentId: z.string().uuid(),
}).strict();

export type RegistrationDocumentParams = z.infer<typeof registrationDocumentParamsSchema>;

/**
 * Validated schema for POST /admin/registrations/:id/trial.
 * Requires Asia/Manila timezone, capacity of 1–10, version check, and explicit confirmation.
 */
export const scheduleTrialSchema = z.object({
  operationId: z.string().uuid(),
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime(),
  timezone: z.literal("Asia/Manila"),
  capacity: z.number().int().min(1).max(10),
  version: z.number().int().positive(),
  confirmed: z.literal(true),
}).strict().refine((data) => new Date(data.endsAt).getTime() > new Date(data.startsAt).getTime(), {
  message: "Trial end time must be after start time.",
  path: ["endsAt"],
});

export type ScheduleTrialInput = z.infer<typeof scheduleTrialSchema>;

/**
 * Validated schema for POST /admin/registrations/:id/decision.
 * Enforces APPROVE or REJECT decision, operationId, version check, and confirmed flag.
 */
const assessmentRating = z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]);

/** Validates the five skill scores and applicant-facing feedback. */
export const freeTrialAssessmentResultSchema = z.object({
  basicTechniques: assessmentRating,
  balanceAndCoordination: assessmentRating,
  flexibility: assessmentRating,
  focusAndDiscipline: assessmentRating,
  physicalEndurance: assessmentRating,
  needsImprovement: z.string().trim().min(1).max(1500),
  recommendedTraining: z.enum(["MODULE_1_TO_3", "REGULAR_TRAINING", "ELITE_TRAINING"]),
}).strict();

export const assessmentDecisionSchema = z.object({
  decision: z.enum(["APPROVE", "REJECT"]),
  operationId: z.string().uuid(),
  version: z.number().int().positive(),
  confirmed: z.literal(true),
  result: freeTrialAssessmentResultSchema.optional(),
  reason: z.string().trim().max(500).optional(),
  noShow: z.literal(true).optional(),
}).strict().refine(value => !value.noShow || (value.decision === "REJECT" && !value.result), {
  message: "A missed assessment must be rejected without assessment ratings.",
  path: ["noShow"],
});

export type AssessmentDecisionInput = z.infer<typeof assessmentDecisionSchema>;

/**
 * Route parameters for retrying an assessment email notification.
 */
export const retryNotificationParamsSchema = z.object({
  id: z.string().uuid(),
  deliveryId: z.string().uuid(),
}).strict();

export type RetryNotificationParams = z.infer<typeof retryNotificationParamsSchema>;

