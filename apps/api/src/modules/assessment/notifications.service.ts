import type { Prisma } from "@prisma/client";
import { ApiError } from "../../middleware/error-handler.js";
import type { AssessmentEmailSender } from "../../lib/email.js";
import type { AssessmentDeliveryState, FreeTrialAssessmentResult, NotificationRetryResponse } from "@oak/shared";
import { appendAudit } from "../audit/audit.service.js";

/** Formatted notification delivery result returned from service operations. */
export type DeliveryExecutionResult = Readonly<{
  deliveryId: string;
  state: AssessmentDeliveryState;
  attemptCount: number;
  providerId?: string | null;
  acceptedAt?: string | null;
}>;

/** Runs each notification query in a fresh authorized, database-only transaction. */
export type AssessmentNotificationDatabase = <T>(
  work: (tx: Prisma.TransactionClient) => Promise<T>,
) => Promise<T>;

/** Database row structure returned from oak_assessment_delivery_context. */
type DeliveryContextRow = {
  deliveryId: string;
  applicationId: string;
  kind: string;
  state: string;
  eventVersion: number;
  attemptCount: number;
  idempotencyKey: string;
  recipientEmail: string;
  applicantName: string;
  startsAt: Date | string | null;
  endsAt: Date | string | null;
  timezone: string;
  decisionStatus: string;
  assessmentResult?: FreeTrialAssessmentResult | null;
  noShow?: boolean | null;
  decisionNote?: string | null;
  trialSnapshot?: { recipientEmail: string; applicantName: string; startsAt: string; endsAt: string } | null;
};

/** Database row structure returned from oak_assessment_delivery_result. */
type DeliveryResultRow = {
  outcome: string;
  deliveryId: string | null;
  state: string | null;
  attemptCount: number | null;
  providerId: string | null;
  acceptedAt: Date | string | null;
};

/**
 * Format a Date object into human-readable Manila timezone date and time.
 * @param date Target Date.
 * @param timezone IANA timezone string (defaults to "Asia/Manila").
 */
function formatSessionTime(date: Date | string | number, timezone: string = "Asia/Manila"): string {
  const d = date instanceof Date ? date : new Date(date);
  return new Intl.DateTimeFormat("en-PH", {
    timeZone: timezone,
    dateStyle: "full",
    timeStyle: "short",
  }).format(d);
}

/**
 * Compose plain-text notification email content for trial schedules or assessment outcomes.
 *
 * @param ctx Delivery context row from PostgreSQL.
 * @returns Subject and plain-text body content.
 */
function assessmentSummary(result: FreeTrialAssessmentResult | null | undefined): string {
  if (!result) return "";
  const recommendations = {
    MODULE_1_TO_3: "Modules 1–3, starting with Module 1",
    REGULAR_TRAINING: "Regular Training (Group Class)",
    ELITE_TRAINING: "Elite Training (One-on-One Private Coaching)",
  };
  return [
    "Free Trial assessment results",
    "Rating scale: 1 Needs Significant Improvement, 2 Needs Improvement, 3 Satisfactory, 4 Good, 5 Excellent",
    `Basic Techniques: ${result.basicTechniques}/5`,
    `Balance and Coordination: ${result.balanceAndCoordination}/5`,
    `Flexibility: ${result.flexibility}/5`,
    `Focus and Discipline: ${result.focusAndDiscipline}/5`,
    `Physical Endurance: ${result.physicalEndurance}/5`,
    `Needs Improvement: ${result.needsImprovement}`,
    `Recommended Training: ${recommendations[result.recommendedTraining]}`,
    "",
    "",
  ].join("\n");
}

function composeNotificationContent(ctx: DeliveryContextRow): { subject: string; text: string } {
  if (ctx.kind === "TRIAL") {
    const startsFormatted = ctx.startsAt ? formatSessionTime(ctx.startsAt, ctx.timezone) : "Scheduled Date";
    const endsFormatted = ctx.endsAt ? formatSessionTime(ctx.endsAt, ctx.timezone) : "";

    const subject = "Your Oak Sports Academy Free Trial Assessment Schedule";
    const text =
      `Hello ${ctx.applicantName},\n\n` +
      `Your free trial assessment session at Oak Sports Academy has been scheduled:\n\n` +
      `• Start: ${startsFormatted}\n` +
      `• End: ${endsFormatted}\n` +
      `• Timezone: ${ctx.timezone}\n\n` +
      `Please arrive 30 minutes prior to your session with appropriate training attire and hydration.\n\n` +
      `If you need to reschedule or have questions, please contact our academy admissions office.\n\n` +
      `Best regards,\nOak Sports Academy Admissions Team`;

    return { subject, text };
  }

  if (ctx.kind === "RESULT") {
    if (ctx.noShow) {
      return {
        subject: "Oak Sports Academy — Missed Free Trial Assessment",
        text: `Hello ${ctx.applicantName},\n\nYour application was rejected because you did not attend your scheduled free trial assessment.\n\nReason: Did not attend\n` +
          (ctx.decisionNote ? `Additional comments: ${ctx.decisionNote}\n` : "") +
          "\nPlease register again to choose a new assessment schedule.\n\nOak Sports Academy Admissions Team",
      };
    }
    const assessment = assessmentSummary(ctx.assessmentResult);
    if (ctx.decisionStatus === "APPROVED") {
      const subject = "Welcome to Oak Sports Academy - Registration Approved!";
      const text =
        `Hello ${ctx.applicantName},\n\n` +
        `Congratulations! Your registration with Oak Sports Academy has been reviewed and officially APPROVED.\n\n` +
        `Your student account is now active. You may now log in to the academy portal using your registered email and password.\n\n` +
        assessment +
        `Welcome to the Oak Sports Academy community!\n\n` +
        `Best regards,\nOak Sports Academy Admissions Team`;

      return { subject, text };
    }

    const subject = "Oak Sports Academy Registration Status Update";
    const text =
      `Hello ${ctx.applicantName},\n\n` +
      `Thank you for your application to Oak Sports Academy.\n\n` +
      `After careful review of your assessment, your registration could not be accepted at this time.\n\n` +
      assessment +
      `We appreciate your interest in our academy and encourage you to reapply in future assessment cycles.\n\n` +
      `Best regards,\nOak Sports Academy Admissions Team`;

    return { subject, text };
  }

  throw new ApiError("INTERNAL_ERROR");
}

/**
 * Execute delivery of a pending assessment notification intent (Trial or Decision Result).
 * 
 * Execution Lifecycle:
 * 1. Resolves safe delivery context via oak_assessment_delivery_context.
 * 2. If already SENT, returns existing sent status without repeating email.
 * 3. Composes plain-text message and calls Resend emailSender with idempotency key.
 * 4. Atomically updates email_deliveries state (SENT with providerId, or FAILED with reasonCode)
 *    via oak_assessment_delivery_result.
 * 
 * @param database Scoped transaction client for legacy callers, or a database runner
 * that commits each query before returning. Production automatic sends use the runner
 * so the provider request does not hold a transaction or send uncommitted decisions.
 * @param deliveryId Target email_deliveries UUID.
 * @param adminId Identity of the authenticated Administrator executing the dispatch.
 * @param emailSender Injected Resend notification sender.
 * @param applicationId Optional expected application, checked before provider dispatch.
 * @returns DeliveryExecutionResult with truthful delivery state.
 */
export async function sendPendingAssessmentNotification(
  database: Prisma.TransactionClient | AssessmentNotificationDatabase,
  deliveryId: string,
  adminId: string,
  emailSender: AssessmentEmailSender,
  applicationId?: string,
): Promise<DeliveryExecutionResult> {
  const runDatabase: AssessmentNotificationDatabase = typeof database === "function"
    ? database : work => work(database);
  const contextRows = await runDatabase(tx => tx.$queryRaw<DeliveryContextRow[]>`
    SELECT context.*, assessment.result AS "assessmentResult", trial.no_show AS "noShow", trial.decision_note AS "decisionNote", delivery.trial_snapshot AS "trialSnapshot"
    FROM public.oak_assessment_delivery_context(
      ${deliveryId}::uuid,
      ${adminId}::uuid
    ) AS context
    JOIN public.email_deliveries delivery ON delivery.id=context."deliveryId"
    LEFT JOIN public.free_trial_assessment_results assessment
      ON context.kind::text = 'RESULT' AND assessment.application_id = context."applicationId"
    LEFT JOIN public.trial_assessments trial
      ON context.kind::text = 'RESULT' AND trial."applicationId" = context."applicationId"
  `);

  const ctx = contextRows[0];
  if (!ctx || (applicationId !== undefined && ctx.applicationId !== applicationId)) {
    throw new ApiError("FORBIDDEN");
  }

  if (ctx.state === "SENT") {
    return {
      deliveryId,
      state: "Sent",
      attemptCount: ctx.attemptCount,
    };
  }

  if (ctx.kind === "TRIAL" && ctx.trialSnapshot && (
    new Date(ctx.trialSnapshot.startsAt).getTime() !== new Date(ctx.startsAt!).getTime() ||
    new Date(ctx.trialSnapshot.endsAt).getTime() !== new Date(ctx.endsAt!).getTime())) {
    // An older failed confirmation must not replace its provider idempotency payload
    // or send an obsolete appointment after a separate schedule-change notification.
    throw new ApiError("REGISTRATION_CONFLICT");
  }
  const { subject, text } = composeNotificationContent(ctx.kind === "TRIAL" && ctx.trialSnapshot ? { ...ctx, ...ctx.trialSnapshot } : ctx);

  let providerId: string | null = null;
  let isSuccess = false;

  try {
    const sendResult = await emailSender({
      to: ctx.recipientEmail,
      subject,
      text,
      idempotencyKey: ctx.idempotencyKey,
    });
    providerId = sendResult.providerId;
    isSuccess = true;
  } catch {
    // Delivery failed: capture failure state truthfully without crashing business caller
    isSuccess = false;
  }

  const resultRows = await runDatabase(tx => tx.$queryRaw<DeliveryResultRow[]>`
    SELECT * FROM public.oak_assessment_delivery_result(
      ${deliveryId}::uuid,
      ${adminId}::uuid,
      ${providerId}::text,
      ${isSuccess}::boolean
    )
  `);

  const res = resultRows[0];
  if (res?.outcome === "FORBIDDEN" || res?.outcome === "NOT_FOUND") {
    throw new ApiError("FORBIDDEN");
  }
  if (!res || (res.outcome !== "OK" && res.outcome !== "ALREADY_SENT")) {
    throw new ApiError("INTERNAL_ERROR");
  }

  return {
    deliveryId,
    state: res.state === "SENT" ? "Sent" : "Failed",
    attemptCount: res.attemptCount ?? ctx.attemptCount + 1,
    providerId: res.providerId,
    acceptedAt: res.acceptedAt ? new Date(res.acceptedAt).toISOString() : null,
  };
}

/**
 * Explicit bounded retry of a failed or pending assessment notification.
 * 
 * Invariants:
 * - Admin authorization required.
 * - Delivery record must belong to the specified applicationId and be of kind TRIAL or RESULT.
 * - OTP deliveries cannot be retried via this endpoint (rejects foreign kinds).
 * - Idempotent: If already SENT, returns 200 with existing Sent status without duplicating the send.
 * - Records an explicit NOTIFICATION_RETRIED audit event inside the same transaction.
 * 
 * @param tx Transaction client scoped to the authenticated Admin session.
 * @param applicationId Target application UUID.
 * @param deliveryId Target email_deliveries UUID.
 * @param adminId Identity of the authenticated Administrator.
 * @param emailSender Injected Resend notification sender.
 * @returns NotificationRetryResponse.
 */
export async function retryAssessmentNotification(
  tx: Prisma.TransactionClient,
  applicationId: string,
  deliveryId: string,
  adminId: string,
  emailSender: AssessmentEmailSender,
): Promise<NotificationRetryResponse> {
  const contextRows = await tx.$queryRaw<DeliveryContextRow[]>`
    SELECT * FROM public.oak_assessment_delivery_context(
      ${deliveryId}::uuid,
      ${adminId}::uuid
    )
  `;

  const ctx = contextRows[0];
  if (!ctx || ctx.applicationId !== applicationId || (ctx.kind !== "TRIAL" && ctx.kind !== "RESULT")) {
    throw new ApiError("FORBIDDEN");
  }

  // Idempotency: if already SENT, do not resend or alter state
  if (ctx.state === "SENT") {
    return {
      deliveryId,
      state: "Sent",
      attemptCount: ctx.attemptCount,
    };
  }

  const result = await sendPendingAssessmentNotification(tx, deliveryId, adminId, emailSender);

  // Record audit log for the explicit retry
  await appendAudit(tx, {
    userId: adminId,
    action: "NOTIFICATION_RETRIED",
    targetEntity: "RegistrationApplication",
    targetId: applicationId,
    payload: {
      deliveryId,
      kind: ctx.kind,
      state: result.state,
      attemptCount: result.attemptCount,
      providerId: result.providerId ?? null,
    },
  });

  return {
    deliveryId: result.deliveryId,
    state: result.state,
    attemptCount: result.attemptCount,
    providerId: result.providerId ?? null,
    acceptedAt: result.acceptedAt ?? null,
  };
}
