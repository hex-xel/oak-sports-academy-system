import { Prisma } from "@prisma/client";
import { isTrialDateAllowed } from "@oak/shared";
import type {
  AdminDocumentSignedUrlResponse,
  AdminRegistrationDetail,
  AdminRegistrationListItem,
  AdminRegistrationListResponse,
  AssessmentDecisionResponse,
  FreeTrialAssessmentResult,
  AssessmentDeliveryState,
  NotificationRetryResponse,
  RegistrationDocumentSlot,
  RegistrationStatus,
  RegistrationStudentType,
  ScheduleTrialResponse,
} from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { appendAudit } from "../audit/audit.service.js";
import type { RegistrationStorage } from "../documents/storage.js";
import type { AssessmentEmailSender } from "../../lib/email.js";
import {
  sendPendingAssessmentNotification,
  retryAssessmentNotification,
} from "./notifications.service.js";
import type {
  AssessmentDecisionInput,
  ListRegistrationsQuery,
  ScheduleTrialInput,
} from "./assessment.schemas.js";

export {
  sendPendingAssessmentNotification,
  retryAssessmentNotification,
};

/**
 * Map Prisma uppercase student type to shared kebab-case type.
 */
function toSharedStudentType(type: "NEW_WHITE_BELT" | "EXPERIENCED"): RegistrationStudentType {
  return type === "NEW_WHITE_BELT" ? "newly-white-belt" : "experienced";
}

/**
 * Map Prisma uppercase registration status to shared Title Case status.
 */
function toSharedStatus(status: "NEW" | "FREE_TRIAL_SCHEDULED" | "APPROVED" | "REJECTED" | "ENROLLED"): RegistrationStatus {
  switch (status) {
    case "NEW": return "New";
    case "FREE_TRIAL_SCHEDULED": return "Free Trial Scheduled";
    case "APPROVED": return "Approved";
    case "REJECTED": return "Rejected";
    case "ENROLLED": return "Enrolled";
  }
}

/**
 * Map Prisma slot enum to shared camelCase slot name.
 */
function toSharedSlot(slot: "PHOTO_2X2" | "VALID_ID" | "VALID_ID_BACK"): RegistrationDocumentSlot {
  const slots = { PHOTO_2X2: "photo2x2", VALID_ID: "validId", VALID_ID_BACK: "validIdBack" } as const;
  return slots[slot];
}

/**
 * Query submitted registrations with bounded pagination, optional search, and status filter.
 * 
 * Security and RLS guarantees:
 * - Queries strictly stage = 'SUBMITTED'; drafts are never returned to Admins.
 * - Current Admin session context is enforced by oak_registration_is_admin() in PostgreSQL RLS.
 * - Applicant account projection is performed through the security-definer oak_registration_account function
 *   to ensure the Admin mask does not bypass self-only user RLS on the users table.
 * - Limit is capped to at most 50 items per page; cursor-based pagination prevents unbounded scanning.
 * 
 * @param tx Transaction client scoped to the authenticated Admin session.
 * @param query Validated query options (search, status, cursor, limit).
 * @returns Bounded paginated list of registration summaries.
 */
export async function listRegistrations(
  tx: Prisma.TransactionClient,
  query: ListRegistrationsQuery,
): Promise<AdminRegistrationListResponse> {
  const take = query.limit + 1;

  // Split multi-word search queries (e.g. "Alex Sample") to match first and last names
  const searchTerms = query.search?.trim().split(/\s+/).filter(Boolean);
  const searchCondition = searchTerms && searchTerms.length > 0
    ? {
        profile: {
          AND: searchTerms.map((term) => ({
            OR: [
              { firstName: { contains: term, mode: "insensitive" as const } },
              { surname: { contains: term, mode: "insensitive" as const } },
              { middleName: { contains: term, mode: "insensitive" as const } },
            ],
          })),
        },
      }
    : {};

  const now = new Date();
  const trialFilter = query.trialQueue ? trialQueueFilter(query.trialQueue, now) : {};
  const approvedBefore = new Date(now.getTime() - 168 * 60 * 60 * 1000);
  const expiryFilter: Prisma.RegistrationApplicationWhereInput = query.enrollmentQueue === "expired" ? {
    status: "APPROVED",
    approvedAt: { lt: approvedBefore },
    enrollment: { is: null },
    enrollmentCheckouts: { none: { purpose: "FIRST", payments: { some: {
      OR: [{ status: "CONFIRMED" }, { status: "PENDING" }],
    } } } },
  } : {};
  const applications = await tx.registrationApplication.findMany({
    where: {
      stage: "SUBMITTED",
      ...(query.status ? { status: query.status } : {}),
      AND: [searchCondition, trialFilter, expiryFilter],
    },
    include: {
      profile: true,
    },
    orderBy: [
      { submittedAt: "desc" },
      { id: "desc" },
    ],
    take,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
  });

  const hasMore = applications.length > query.limit;
  const itemsToReturn = hasMore ? applications.slice(0, query.limit) : applications;
  const nextCursor = hasMore ? itemsToReturn[itemsToReturn.length - 1]?.id ?? null : null;

  // Keep the same authorized projection while avoiding a database round trip per row.
  const accounts = itemsToReturn.length ? await tx.$queryRaw<Array<{ applicationId: string; email: string }>>`
    SELECT requested.id AS "applicationId", account.email
    FROM unnest(ARRAY[${Prisma.join(itemsToReturn.map(app => app.id))}]::uuid[]) AS requested(id)
    CROSS JOIN LATERAL public.oak_registration_account(requested.id) account
  ` : [];
  const accountsByApplication = new Map(accounts.map(account => [account.applicationId, account]));

  const items: AdminRegistrationListItem[] = [];
  for (const app of itemsToReturn) {
    const acc = accountsByApplication.get(app.id);
    if (!acc || !app.profile || !app.submittedAt) continue;

    const fullName = [app.profile.firstName, app.profile.middleName, app.profile.surname]
      .filter(Boolean)
      .join(" ");

    const enrollmentDeadlineAt = app.status === "APPROVED" && app.approvedAt
      ? new Date(app.approvedAt.getTime() + 168 * 60 * 60 * 1000)
      : null;
    items.push({
      id: app.id,
      userId: app.userId,
      studentType: toSharedStudentType(app.studentType),
      status: toSharedStatus(app.status),
      submittedAt: app.submittedAt.toISOString(),
      ...(enrollmentDeadlineAt ? {
        enrollmentDeadlineAt: enrollmentDeadlineAt.toISOString(),
        enrollmentDaysLeft: Math.max(0, Math.ceil((enrollmentDeadlineAt.getTime() - now.getTime()) / 86_400_000)),
      } : {}),
      applicantName: fullName,
      email: acc.email,
      dateOfBirth: app.profile.dateOfBirth.toISOString().slice(0, 10),
      ageAtSubmission: app.profile.ageAtSubmission,
      hasGuardian: Boolean(app.profile.guardianName),
    });
  }

  return { items, nextCursor };
}

/**
 * Retrieve comprehensive details for a submitted registration application.
 * 
 * Security and RLS guarantees:
 * - Rejects any application that does not exist or is not in stage = 'SUBMITTED' with FORBIDDEN (403).
 * - Enforces least-privilege projection: objectKey, checksum, and passwordHash are NEVER returned.
 * - Account email and verification status are fetched via oak_registration_account, respecting self-only RLS.
 * - Guardian details are conditionally exposed only when applicable (applicant under 18 or guardian provided).
 * 
 * @param tx Transaction client scoped to the authenticated Admin session.
 * @param applicationId Target registration application UUID.
 * @returns Safe AdminRegistrationDetail object.
 * @throws ApiError("FORBIDDEN") if not found or unauthorized.
 */
export async function getRegistrationDetail(
  tx: Prisma.TransactionClient,
  applicationId: string,
): Promise<AdminRegistrationDetail> {
  const application = await tx.registrationApplication.findUnique({
    where: { id: applicationId },
    include: {
      profile: true,
      consents: {
        orderBy: { acceptedAt: "desc" },
      },
      documents: {
        where: { state: "ATTACHED" },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          slot: true,
          state: true,
          mimeType: true,
          byteSize: true,
          width: true,
          height: true,
          createdAt: true,
        },
      },
      trial: true,
      trialChoice: { include: { slot: true } },
      submissionEmail: { select: { state: true, attempts: true, acceptedAt: true } },
      deliveries: {
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          kind: true,
          state: true,
          acceptedAt: true,
          createdAt: true,
          trialSnapshot: true,
        },
      },
    },
  });

  if (!application || application.stage !== "SUBMITTED" || !application.profile || !application.submittedAt) {
    throw new ApiError("FORBIDDEN");
  }

  // Retrieve account projections via security-definer function preserving self-only user RLS
  const accounts = await tx.$queryRaw<Array<{ id: string; email: string; displayName: string | null; emailVerifiedAt: Date | null }>>`
    SELECT * FROM public.oak_registration_account(${applicationId}::uuid)
  `;
  const account = accounts[0];
  if (!account) {
    throw new ApiError("FORBIDDEN");
  }

  const [feedback] = await tx.$queryRaw<{ result: FreeTrialAssessmentResult }[]>`
    SELECT result FROM public.free_trial_assessment_results WHERE application_id = ${applicationId}::uuid
  `;
  const isMinorOrHasGuardian = application.profile.ageAtSubmission < 18 || Boolean(application.profile.guardianName);

  return {
    ...(feedback && { assessmentResult: feedback.result }),
    id: application.id,
    userId: application.userId,
    studentType: toSharedStudentType(application.studentType),
    status: toSharedStatus(application.status),
    stage: "SUBMITTED",
    submittedAt: application.submittedAt.toISOString(),
    version: application.version,
    account: {
      id: account.id,
      email: account.email,
      displayName: account.displayName,
      emailVerifiedAt: account.emailVerifiedAt ? account.emailVerifiedAt.toISOString() : null,
    },
    profile: {
      firstName: application.profile.firstName,
      middleName: application.profile.middleName,
      surname: application.profile.surname,
      gender: application.profile.gender,
      dateOfBirth: application.profile.dateOfBirth.toISOString().slice(0, 10),
      ageAtSubmission: application.profile.ageAtSubmission,
      mobile: application.profile.mobile,
      houseAndLot: application.profile.houseAndLot,
      barangay: application.profile.barangay,
      municipality: application.profile.municipality,
      province: application.profile.province,
      validIdType: application.profile.validIdType,
      guardian: isMinorOrHasGuardian && application.profile.guardianName ? {
        name: application.profile.guardianName,
        relationship: application.profile.guardianRelationship ?? "",
        occupation: application.profile.guardianOccupation ?? "",
        contact: application.profile.guardianContact ?? "",
      } : null,
    },
    consents: application.consents.map((c) => ({
      id: c.id,
      policyVersion: c.policyVersion,
      waiver: c.waiver,
      fitness: c.fitness,
      terms: c.terms,
      acceptedAt: c.acceptedAt.toISOString(),
    })),
    documents: application.documents.map((d) => ({
      id: d.id,
      slot: toSharedSlot(d.slot),
      state: d.state as "READY" | "ATTACHED",
      mimeType: d.mimeType,
      byteSize: d.byteSize,
      width: d.width,
      height: d.height,
      createdAt: d.createdAt.toISOString(),
    })),
    submissionEmail: application.submissionEmail ? {
      state: application.submissionEmail.state,
      attempts: application.submissionEmail.attempts,
      acceptedAt: application.submissionEmail.acceptedAt?.toISOString() ?? null,
    } : null,
    selectedTrial: application.trialChoice ? {
      automaticallyScheduled:application.trialChoice.automaticallyScheduled,
      slotId: application.trialChoice.slotId,
      startsAt: application.trialChoice.slot.startsAt.toISOString(),
      endsAt: application.trialChoice.slot.endsAt.toISOString(),
      capacity: application.trialChoice.slot.capacity,
      originalStartsAt: application.trialChoice.selectedStart.toISOString(),
      originalEndsAt: application.trialChoice.selectedEnd.toISOString(),
    } : null,
    trial: application.trial ? {
      id: application.trial.id,
      startsAt: application.trial.startsAt.toISOString(),
      endsAt: application.trial.endsAt.toISOString(),
      timezone: application.trial.timezone,
      capacity: application.trial.capacity,
      scheduledBy: application.trial.scheduledBy,
      decidedBy: application.trial.decidedBy,
      completedAt: application.trial.completedAt ? application.trial.completedAt.toISOString() : null,
      noShow: application.trial.noShow,
      decisionNote: application.trial.decisionNote,
    } : null,
    deliveries: application.deliveries.map((del) => ({
      id: del.id,
      kind: del.kind,
      state: del.state,
      acceptedAt: del.acceptedAt ? del.acceptedAt.toISOString() : null,
      createdAt: del.createdAt.toISOString(),
      outdated: del.kind === "TRIAL" && !!application.trial && !!del.trialSnapshot && typeof del.trialSnapshot === "object" && !Array.isArray(del.trialSnapshot) && (
        Date.parse(String(del.trialSnapshot["startsAt"])) !== application.trial.startsAt.getTime() ||
        Date.parse(String(del.trialSnapshot["endsAt"])) !== application.trial.endsAt.getTime()),
    })),
  };
}

/**
 * Generate a short-lived signed URL for an attached private registration document.
 * 
 * Security and RLS guarantees:
 * - Requires Admin authorization; cross-application or unattached documents fail closed with FORBIDDEN (403).
 * - Object key is resolved internally from PostgreSQL; clients cannot supply an arbitrary storage key or bucket.
 * - URL expires in 60 seconds, minimizing window of exposure.
 * 
 * @param tx Transaction client scoped to the authenticated Admin session.
 * @param applicationId Registration application UUID.
 * @param documentId Document UUID.
 * @param storage Private storage adapter configured with server-only credentials.
 * @returns Short-lived signed URL and document metadata.
 * @throws ApiError("FORBIDDEN") if not found, wrong application, or unattached.
 */
export async function getRegistrationDocumentSignedUrl(
  tx: Prisma.TransactionClient,
  applicationId: string,
  documentId: string,
  storage: RegistrationStorage,
): Promise<AdminDocumentSignedUrlResponse> {
  const document = await tx.registrationDocument.findFirst({
    where: {
      id: documentId,
      applicationId,
      state: "ATTACHED",
      application: {
        stage: "SUBMITTED",
      },
    },
    select: {
      id: true,
      objectKey: true,
      slot: true,
      mimeType: true,
    },
  });

  if (!document) {
    throw new ApiError("FORBIDDEN");
  }

  if (!storage.createSignedUrl) {
    throw new ApiError("INTERNAL_ERROR");
  }

  const signedUrl = await storage.createSignedUrl(document.objectKey, 60);

  return {
    signedUrl,
    expiresInSeconds: 60,
    slot: toSharedSlot(document.slot),
    mimeType: document.mimeType,
  };
}

/**
 * Schedule or reschedule a free trial assessment for a submitted applicant.
 * 
 * Atomicity & Security guarantees:
 * - Handled by the security-definer function oak_assessment_schedule_trial.
 * - Enforces version check (optimistic concurrency): mismatched version returns 409 REGISTRATION_CONFLICT.
 * - Transitions status to FREE_TRIAL_SCHEDULED, updates trial_assessments, and inserts PENDING email delivery.
 * - Appends TRIAL_SCHEDULED audit event inside the same transaction.
 * 
 * @param tx Transaction client scoped to the authenticated Admin session.
 * @param applicationId Target application UUID.
 * @param input Validated trial parameters (startsAt, endsAt, capacity, timezone, version, operationId).
 * @param adminId Identity of the authenticated Administrator.
 * @returns Safe ScheduleTrialResponse payload.
 */
export async function scheduleTrial(
  tx: Prisma.TransactionClient,
  applicationId: string,
  input: ScheduleTrialInput,
  adminId: string,
): Promise<ScheduleTrialResponse> {
  const choice = await tx.registrationTrialChoice.findUnique({
    where: { applicationId },
    include: { slot: true },
  });
  // Automatic appointments use explicit occupied-slot changes, never a second confirmation email.
  if(choice?.automaticallyScheduled) throw new ApiError("REGISTRATION_CONFLICT");
  // Admin rescheduling preserves the original choice separately; confirmation uses
  // the slot's current reviewed times rather than caller-supplied dates.
  const startsAt = choice?.slot.startsAt ?? new Date(input.startsAt);
  const endsAt = choice?.slot.endsAt ?? new Date(input.endsAt);
  const capacity = choice?.slot.capacity ?? input.capacity;
  // Calendar-day rule, not device-local date or a new same-day start-time restriction.
  // Reject before SQL/audit/delivery so a forged request cannot bypass the date picker.
  if (!isTrialDateAllowed(startsAt)) throw new ApiError("VALIDATION_ERROR");

  const rows = await tx.$queryRaw<Array<{
    outcome: string;
    trialId: string | null;
    newVersion: number | null;
    startsAt: Date | null;
    endsAt: Date | null;
    deliveryId: string | null;
  }>>`
    SELECT * FROM public.oak_assessment_schedule_trial(
      ${applicationId}::uuid,
      ${input.operationId}::uuid,
      ${input.version}::integer,
      ${startsAt}::timestamptz,
      ${endsAt}::timestamptz,
      ${capacity}::integer,
      ${adminId}::uuid
    )
  `.catch((error: unknown) => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.meta?.["code"] === "23P01") throw new ApiError("SCHEDULE_ASSESSMENT_CONFLICT");
    throw error;
  });

  const result = rows[0];
  if (!result) throw new ApiError("INTERNAL_ERROR");

  if (result.outcome === "FORBIDDEN") throw new ApiError("FORBIDDEN");
  if (result.outcome === "NOT_FOUND") throw new ApiError("FORBIDDEN");
  if (result.outcome === "CONFLICT") throw new ApiError("REGISTRATION_CONFLICT");
  if (result.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
  if (result.outcome !== "OK" || !result.trialId || !result.newVersion || !result.startsAt || !result.endsAt || !result.deliveryId) {
    throw new ApiError("INTERNAL_ERROR");
  }
  await tx.$executeRaw`SELECT public.oak_capture_trial_email(${result.deliveryId}::uuid)`;

  // Atomically commit audit record
  await appendAudit(tx, {
    userId: adminId,
    action: "TRIAL_SCHEDULED",
    targetEntity: "RegistrationApplication",
    targetId: applicationId,
    payload: {
      trialId: result.trialId,
      version: result.newVersion,
      startsAt: result.startsAt.toISOString(),
      endsAt: result.endsAt.toISOString(),
      capacity,
      timezone: input.timezone,
      deliveryId: result.deliveryId,
    },
  });

  return {
    trialId: result.trialId,
    applicationId,
    status: "Free Trial Scheduled",
    version: result.newVersion,
    startsAt: result.startsAt.toISOString(),
    endsAt: result.endsAt.toISOString(),
    timezone: "Asia/Manila",
    capacity,
    delivery: {
      id: result.deliveryId,
      state: "Pending",
    },
  };
}

/**
 * Record an assessment decision (APPROVE or REJECT) for a submitted applicant.
 * 
 * Atomicity & Security guarantees:
 * - Handled by the security-definer function oak_assessment_decide.
 * - Approval is permitted ONLY if a trial was scheduled (status = FREE_TRIAL_SCHEDULED).
 * - On approval, atomically transitions application status to APPROVED and activates student account (status = ACTIVE).
 * - On rejection, application status becomes REJECTED, and student account stays non-ACTIVE (PENDING_APPROVAL).
 * - Never activates enrollment or deletion.
 * - Inserts PENDING email delivery record and commits audit event inside the same transaction.
 * 
 * @param tx Transaction client scoped to the authenticated Admin session.
 * @param applicationId Target application UUID.
 * @param input Validated decision parameters (decision, version, confirmed, operationId, reason).
 * @param adminId Identity of the authenticated Administrator.
 * @returns Safe AssessmentDecisionResponse payload.
 */
export async function recordAssessmentDecision(
  tx: Prisma.TransactionClient,
  applicationId: string,
  input: AssessmentDecisionInput,
  adminId: string,
): Promise<AssessmentDecisionResponse> {
  type DecisionRow = {
    outcome: string;
    newStatus: string | null;
    newVersion: number | null;
    deliveryId: string | null;
  };
  const rows = input.noShow
    ? await tx.$queryRaw<DecisionRow[]>`
      SELECT * FROM public.oak_assessment_no_show(
        ${applicationId}::uuid, ${input.operationId}::uuid, ${input.version}::integer,
        ${adminId}::uuid, ${input.reason ?? null}::text)
    `
    : input.result
    ? await tx.$queryRaw<DecisionRow[]>`
      SELECT * FROM public.oak_assessment_decide_with_result(
        ${applicationId}::uuid, ${input.operationId}::uuid, ${input.version}::integer,
        ${input.decision}::text, ${adminId}::uuid, ${JSON.stringify(input.result)}::jsonb
      )
    `
    : await tx.$queryRaw<DecisionRow[]>`
    SELECT * FROM public.oak_assessment_decide(
      ${applicationId}::uuid,
      ${input.operationId}::uuid,
      ${input.version}::integer,
      ${input.decision}::text,
      ${adminId}::uuid
    )
  `;

  const result = rows[0];
  if (!result) throw new ApiError("INTERNAL_ERROR");

  if (result.outcome === "FORBIDDEN") throw new ApiError("FORBIDDEN");
  if (result.outcome === "NOT_FOUND") throw new ApiError("FORBIDDEN");
  if (result.outcome === "CONFLICT") throw new ApiError("REGISTRATION_CONFLICT");
  if (result.outcome === "INVALID") throw new ApiError("VALIDATION_ERROR");
  if (result.outcome !== "OK" || !result.newStatus || !result.newVersion || !result.deliveryId) {
    throw new ApiError("INTERNAL_ERROR");
  }

  const auditAction = input.decision === "APPROVE" ? "REGISTRATION_APPROVED" : "REGISTRATION_REJECTED";

  // Atomically commit audit record
  await appendAudit(tx, {
    userId: adminId,
    action: auditAction,
    targetEntity: "RegistrationApplication",
    targetId: applicationId,
    payload: {
      decision: input.decision,
      status: result.newStatus,
      version: result.newVersion,
      reason: input.reason ?? null,
      ...(input.noShow ? { noShow: true } : {}),
      deliveryId: result.deliveryId,
    },
  });

  return {
    applicationId,
    status: input.decision === "APPROVE" ? "Approved" : "Rejected",
    version: result.newVersion,
    decidedAt: new Date().toISOString(),
    delivery: {
      id: result.deliveryId,
      state: "Pending",
    },
  };
}


function trialQueueFilter(queue: NonNullable<ListRegistrationsQuery["trialQueue"]>,
  now: Date): Prisma.RegistrationApplicationWhereInput {
  return {
    status: "FREE_TRIAL_SCHEDULED",
    trial: { is: {
      completedAt: null,
      endsAt: queue === "upcoming" ? { gt: now } : { lte: now },
    } },
  };
}

/**
 * Count the existing Administrator queues without projecting applicant or payment details.
 * @param tx Verified Administrator transaction.
 * @returns Full queue counts independent of cursor pagination.
 * @throws Database errors if a count cannot be read.
 */
export async function countAdminHomeQueues(tx: Prisma.TransactionClient) {
  const now = new Date();
  const stage = "SUBMITTED";
  const { readAdminTrainingQueues } = await import("../enrollment/training-admin.service.js");
  const [newRegistrations, upcomingTrials, waitingResults, approvedApplicants, pendingPayments, attendance, training] =
    await Promise.all([
      tx.registrationApplication.count({ where: { stage, status: "NEW" } }),
      tx.registrationApplication.count({ where: { stage, ...trialQueueFilter("upcoming", now) } }),
      tx.registrationApplication.count({ where: { stage, ...trialQueueFilter("waiting_result", now) } }),
      tx.registrationApplication.count({ where: { stage, status: "APPROVED" } }),
      tx.enrollmentPayment.count({ where: { status: "PENDING" } }),
      tx.$queryRaw<Array<{ pendingAbsences: number; todaySessions: number }>>`
        SELECT * FROM public.oak_admin_home_attendance_totals(${now}::timestamptz)`,
      readAdminTrainingQueues(tx, null, 0),
    ]);
  return { newRegistrations, upcomingTrials, waitingResults, approvedApplicants, pendingPayments,
    ...attendance[0], dueRenewals: training.dueRenewals,
    pendingBeltApplications: training.pendingBeltApplications };
}
