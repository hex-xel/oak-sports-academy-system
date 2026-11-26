import type { RegistrationDocumentSlot, RegistrationStatus, RegistrationStudentType } from "./registration.js";

/** Bounded summary row for Administrator registration review. */
export type AdminRegistrationListItem = Readonly<{
  id: string;
  userId: string;
  studentType: RegistrationStudentType;
  status: RegistrationStatus;
  submittedAt: string;
  enrollmentDaysLeft?: number;
  enrollmentDeadlineAt?: string;
  applicantName: string;
  email: string;
  dateOfBirth: string;
  ageAtSubmission: number;
  hasGuardian: boolean;
}>;

/** Paginated list response for Administrator registration review. */
export type AdminRegistrationListResponse = Readonly<{
  items: readonly AdminRegistrationListItem[];
  nextCursor?: string | null;
}>;

/** Full registration detail for Administrator evaluation. */
export type AdminRegistrationDetail = Readonly<{
  id: string;
  userId: string;
  studentType: RegistrationStudentType;
  status: RegistrationStatus;
  stage: "SUBMITTED";
  submittedAt: string;
  version: number;
  account: Readonly<{
    id: string;
    email: string;
    displayName: string | null;
    emailVerifiedAt: string | null;
  }>;
  profile: Readonly<{
    firstName: string;
    middleName: string | null;
    surname: string;
    gender: string;
    dateOfBirth: string;
    ageAtSubmission: number;
    mobile: string;
    houseAndLot: string;
    barangay: string;
    municipality: string;
    province: string;
    validIdType: string;
    guardian?: Readonly<{
      name: string;
      relationship: string;
      occupation: string;
      contact: string;
    }> | null;
  }>;
  consents: ReadonlyArray<{
    id: string;
    policyVersion: string;
    waiver: boolean;
    fitness: boolean;
    terms: boolean;
    acceptedAt: string;
  }>;
  documents: ReadonlyArray<{
    id: string;
    slot: RegistrationDocumentSlot;
    state: "READY" | "ATTACHED";
    mimeType: string;
    byteSize: number;
    width: number;
    height: number;
    createdAt: string;
  }>;
  assessmentResult?: FreeTrialAssessmentResult;
  submissionEmail?: Readonly<{ state: string; attempts: number; acceptedAt: string | null }> | null;
  selectedTrial?: Readonly<{
    automaticallyScheduled?: boolean;
    slotId: string;
    startsAt: string;
    endsAt: string;
    capacity: number;
    originalStartsAt?: string;
    originalEndsAt?: string;
  }> | null;
  trial?: Readonly<{
    id: string;
    startsAt: string;
    endsAt: string;
    timezone: string;
    capacity: number;
    scheduledBy: string;
    decidedBy?: string | null;
    completedAt?: string | null;
    noShow?: boolean;
    decisionNote?: string | null;
  }> | null;
  deliveries?: ReadonlyArray<{
    id: string;
    kind: string;
    state: string;
    acceptedAt?: string | null;
    createdAt: string;
    outdated?: boolean;
  }>;
}>;

/** Response carrying a short-lived signed URL for reading a private registration document. */
export type AdminDocumentSignedUrlResponse = Readonly<{
  signedUrl: string;
  expiresInSeconds: number;
  slot: RegistrationDocumentSlot;
  mimeType: string;
}>;

/** Delivery status representation for notification intents. */
export type AssessmentDeliveryState = "Pending" | "Sent" | "Failed";

/** Request payload for scheduling or rescheduling a free trial session. */
export type ScheduleTrialRequest = Readonly<{
  operationId: string;
  startsAt: string;
  endsAt: string;
  timezone: "Asia/Manila";
  capacity: number;
  version: number;
  confirmed: boolean;
}>;

/** Response payload confirming atomic trial schedule creation. */
export type ScheduleTrialResponse = Readonly<{
  trialId: string;
  applicationId: string;
  status: "Free Trial Scheduled";
  version: number;
  startsAt: string;
  endsAt: string;
  timezone: "Asia/Manila";
  capacity: number;
  delivery: Readonly<{
    id: string;
    state: AssessmentDeliveryState;
  }>;
}>;

/** Each skill is scored from 1 (Needs Significant Improvement) to 5 (Excellent). */
export type FreeTrialAssessmentRating = 1 | 2 | 3 | 4 | 5;

/** Training recommendation recorded by the Administrator after assessing the student. */
export type FreeTrialTrainingRecommendation = "MODULE_1_TO_3" | "REGULAR_TRAINING" | "ELITE_TRAINING";

/** Structured Free Trial feedback intended for the applicant. */
export type FreeTrialAssessmentResult = Readonly<{
  basicTechniques: FreeTrialAssessmentRating;
  balanceAndCoordination: FreeTrialAssessmentRating;
  flexibility: FreeTrialAssessmentRating;
  focusAndDiscipline: FreeTrialAssessmentRating;
  physicalEndurance: FreeTrialAssessmentRating;
  needsImprovement: string;
  recommendedTraining: FreeTrialTrainingRecommendation;
}>;

/** Request payload for deciding an application assessment (approval or rejection). */
export type AssessmentDecisionRequest = Readonly<{
  decision: "APPROVE" | "REJECT";
  operationId: string;
  version: number;
  confirmed: boolean;
  result?: FreeTrialAssessmentResult;
  reason?: string;
  noShow?: true;
}>;

/** Response payload confirming atomic assessment decision. */
export type AssessmentDecisionResponse = Readonly<{
  applicationId: string;
  status: "Approved" | "Rejected";
  version: number;
  decidedAt: string;
  delivery: Readonly<{
    id: string;
    state: AssessmentDeliveryState;
  }>;
}>;

/** Response payload for explicit notification retry. */
export type NotificationRetryResponse = Readonly<{
  deliveryId: string;
  state: AssessmentDeliveryState;
  attemptCount: number;
  providerId?: string | null;
  acceptedAt?: string | null;
}>;


/** Own approved assessment with its enrollment context. */
export type StudentFreeTrialResult = Readonly<{
  result: FreeTrialAssessmentResult;
  approvedAt: string;
  enrollmentDeadline: string;
  enrolled: boolean;
}>;
