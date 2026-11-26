/** Regular training lifecycle; no automatic completed/attendance state. */
export type TrainingSessionStatus = "Draft" | "Published" | "Cancelled";
/** Fixed approved bands, with no ceiling on the last group. */
export type SchedulingAgeBandCode = "AGE_3_5" | "AGE_6_10" | "AGE_11_15" | "AGE_16_PLUS";
/** Session category is distinct from payment offer/uniform and later module progression. */
export type ScheduledTrainingKind = "module-1-group" | "module-2-group" | "experienced-group" | "experienced-elite";
/** Experienced program only; Module1 has null program. */
export type ScheduledProgram = "kyorugi" | "poomsae" | "mixed";
/** Immutable own-recipient change, independent of payment and delivery status. */
export type ScheduleChangeKind = "Assigned" | "Changed" | "Cancelled";
/** Current-account session projection; never a class roster or private coach directory. */
export type OwnScheduledSession = Readonly<{
  id: string; assignmentId: string; version: number; revisionId: string;
  trainingKind: ScheduledTrainingKind; program: ScheduledProgram | null;
  coachName: string; areaName: string; startsAt: string; endsAt: string; timezone: "Asia/Manila";
  status: Exclude<TrainingSessionStatus, "Draft">; cancellationReason: string | null;
}>;
/** Bounded own calendar page; empty is a successful result, not a failed read. */
export type StudentSchedulePage = Readonly<{
  studentId: string; retrievedAt: string; timezone: "Asia/Manila";
  availability: "scheduled" | "no-assignments" | "not-enrolled";
  items: readonly OwnScheduledSession[]; nextCursor: string | null;
}>;
/** Stable own event with reviewed public snapshots only; excludes classmates/provider internals. */
export type ScheduleChange = Readonly<{
  id: string; sessionId: string; assignmentId: string; revisionId: string; kind: ScheduleChangeKind;
  before: OwnScheduledSession | null; after: OwnScheduledSession; createdAt: string;
}>;
/** Independent event cursor preserves compatibility with the payment notification feed. */
export type ScheduleChangePage = Readonly<{
  studentId: string; retrievedAt: string; items: readonly ScheduleChange[]; nextCursor: string | null;
}>;
/** Explicit Admin-only resource profile; contains no login credentials/contact information. */
export type SchedulingResource = Readonly<{ id: string; displayName: string; active: boolean; version: number }>;
/** Versioned fixed policy projection; maxAge=null denotes the 16+ band. */
export type SchedulingBand = Readonly<{ id: string; code: SchedulingAgeBandCode; minAge: number; maxAge: number | null; policyVersion: number }>;
/** One resource per explicit dated availability interval; no implicit default timetable. */
export type SchedulingAvailability = Readonly<{ id: string; startsAt: string; endsAt: string; version: number }> &
  (Readonly<{ coachId: string; areaId: null }> | Readonly<{ coachId: null; areaId: string }>);
/** Immutable original Admin configuration receipt; replay never substitutes a newer resource version. */
export type SchedulingConfigurationReceipt = Readonly<{ operationId: string }> &
  (Readonly<{ kind: "coach" | "area"; record: SchedulingResource }> | Readonly<{ kind: "availability"; record: SchedulingAvailability }>);
/** One atomically committed common interval, retaining both actual resource window identities. */
export type SchedulingAvailabilityPairReceipt=Readonly<{operationId:string;kind:"availability-pair";
  record:Readonly<{coach:SchedulingAvailability;area:SchedulingAvailability}>}>;
/** Minimal Admin roster projection; excludes identity documents, contact details and raw eligibility snapshots. */
export type AdminScheduleAssignment = Readonly<{
  id: string; studentId: string; studentName: string; entitlementId: string;
  state: "Active" | "Released"; version: number; issues: readonly SchedulingIssue[];
}>;
/** Actual Admin class detail; IDs and row counts never substitute for server authorization. */
export type AdminTrainingSession = Readonly<{
  /** Explicit saved Group module; null/absent preserves historical unclassified classes. */
  module?: 1 | 2 | null;
  id: string; version: number; status: TrainingSessionStatus; trainingKind: ScheduledTrainingKind; program: ScheduledProgram | null;
  startsAt: string; endsAt: string; timezone: "Asia/Manila"; capacity: number;
  ageBand: SchedulingBand; coach: SchedulingResource; area: SchedulingResource;
  coachName: string; areaName: string;
  roster: readonly AdminScheduleAssignment[]; cancellationReason: string | null;
}>;
/** Bounded Admin query result, separate from Student calendar projection. */
export type AdminSchedulePage = Readonly<{ retrievedAt: string; items: readonly AdminTrainingSession[]; nextCursor: string | null }>;
/** Read-only advisory result; stale suggestions must be revalidated before any reservation. */
export type WeeklyScheduleRecommendation = Readonly<{
  studentId: string; weekStart: string; targetCount: 2 | 3; retrievedAt: string;
  selections: readonly Readonly<{ sessionId: string; version: number; fixed: boolean;
    startsAt: string; endsAt: string; trainingKind: ScheduledTrainingKind; program: ScheduledProgram | null; coachName: string; areaName: string }>[];
  totalScore: number; computationMilliseconds: number;
}>;
/** Strict Admin choices; optional end overrides Group90/Elite60 default. Server validates eligibility/reservations. */
export type CreateTrainingSessionRequest = Readonly<{
  operationId: string; startsAt: string; endsAt?: string; ageBandId: string; coachId: string; areaId: string;
  studentType: "newly-white-belt" | "experienced"; program?: ScheduledProgram;
  classType?: "GROUP" | "ELITE";
  module?: 1 | 2;
  capacity: number; studentIds: readonly string[];
}>;
/** Full final-state revision; confirmation/reason additionally required by service for Published. */
export type UpdateTrainingSessionRequest = CreateTrainingSessionRequest & Readonly<{
  expectedVersion: number; confirmed?: true; reason?: string;
}>;
/** Explicit versioned publication of a current future Draft. */
export type PublishTrainingSessionRequest = Readonly<{ operationId: string; expectedVersion: number; confirmed: true }>;
/** Future-only cancellation; no refund/attendance credit is implied. */
export type CancelTrainingSessionRequest = PublishTrainingSessionRequest & Readonly<{ reason: string }>;
/** Safe scheduling-specific issue, not an expansion of the existing login-field error contract. */
export type SchedulingIssue = Readonly<{
  code: "AGE_BAND" | "PAID_VALIDITY" | "PREFERENCE" | "WEEKLY_LIMIT" | "RESERVATION_BUDGET" | "OVERLAP" | "AVAILABILITY" | "MINIMUM_GROUP" | "WEEKLY_SHORTFALL";
  studentId?: string;
}>;
/** Authoritative Admin receipt for an actor-bound operation; ID alone cannot authorize replay. */
export type SchedulingMutationReceipt = Readonly<{
  operationId: string; targetId: string; resource: "coach" | "area" | "availability" | "session";
  version: number; status: TrainingSessionStatus | null; warnings: readonly SchedulingIssue[];
}>;
/** Draft-only immutable receipt, including owned row IDs for reconciliation; no eligibility/DOB evidence. */
export type SchedulingDraftReceipt = SchedulingMutationReceipt & Readonly<{
  resource: "session"; status: "Draft"; revisionId: string; assignmentIds: readonly string[];
}>;
/** Original committed publication result; event IDs are Admin reconciliation metadata, never a delivery claim. */
export type SchedulingPublicationReceipt = SchedulingMutationReceipt & Readonly<{
  resource: "session"; status: "Published"; revisionId: string; assignmentIds: readonly string[]; eventIds: readonly string[];
}>;
/** Original atomic revision/cancellation result; final active and released assignments are distinct, events are not delivery receipts. */
export type SchedulingChangeReceipt = SchedulingMutationReceipt & Readonly<{
  resource: "session"; status: "Published" | "Cancelled"; revisionId: string;
  assignmentIds: readonly string[]; releasedAssignmentIds: readonly string[]; eventIds: readonly string[];
}>;
/** Admin-only candidate preview; a preview never reserves a place or authorizes a later save. */
export type SchedulingCandidatePage = Readonly<{
  items: readonly Readonly<{ studentId: string; studentName: string; eligible: boolean;
    reason: "AGE_BAND" | "PAID_VALIDITY" | "TRAINING_TYPE" | "PREFERENCE" | "WEEKLY_LIMIT" | "RESERVATION_BUDGET" | "OVERLAP" | null }>[];
  nextCursor: string | null;
}>;
/** One bounded Admin workspace read replaces per-panel request fan-out; directories and windows retain cursors. */
export type AdminSchedulingWorkspace = Readonly<{
  /** Absent/false keeps the private planning choice unavailable; never authorizes a write. */
  eliteSchedulingAvailable?: boolean;
  sessions: AdminSchedulePage;
  coaches: Readonly<{ items: readonly SchedulingResource[]; nextCursor: string | null }>;
  areas: Readonly<{ items: readonly SchedulingResource[]; nextCursor: string | null }>;
  bands: readonly SchedulingBand[];
  windows: Readonly<{ items: readonly SchedulingAvailability[]; nextCursor: string | null }>;
}>;
