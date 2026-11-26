import type { EnrollmentProgram, PaymentDestinationSnapshot, PaymentMethod, PaymentStatus } from "./enrollment.js";

/** Supported assessed modules only; no Module 3 or belt/type authority. */
export type RenewalModule = 1 | 2;
/** Explicit shared-payment purpose; existing first-payment DTOs remain unchanged. */
export type TrainingPaymentPurpose = "FIRST" | "RENEWAL";
/** Supported renewal shapes; Elite availability stays controlled by the server catalog. */
export type RenewalOfferCode = "MODULE_1_GROUP_RENEWAL" | "MODULE_2_GROUP_RENEWAL" | "EXPERIENCED_GROUP_RENEWAL" | "EXPERIENCED_ELITE_RENEWAL";
/** Assessed progress, independently versioned from payment and attendance. */
export type ModuleProgress = Readonly<{
  module: RenewalModule; version: number; state: "InProgress" | "Completed";
  completedAt: string | null;
}>;
/** Explicit assessed Admin operation; actual paid training and sequence are server checked. */
export type CompleteModuleRequest = Readonly<{
  operationId: string; expectedVersion: number; assessmentNote: string; confirmed: true;
}>;
/** Audited reversal; dependent Pending/Confirmed payments block the operation. */
export type ReverseModuleCompletionRequest = Readonly<{
  operationId: string; expectedVersion: number; reason: string; confirmed: true;
}>;
/** Original progression receipt; current progress must be fetched separately after recovery. */
export type ModuleProgressReceipt = Readonly<{
  operationId: string; studentId: string; progressId: string; revisionId: string; progress: ModuleProgress; recordedAt: string;
}>;
/** Current or historical paid-cycle projection; UUID possession is never authorization. */
export type RenewalPackage = Readonly<{
  id: string; enrollmentId: string; cycle: number; kind: TrainingPaymentPurpose;
  module: RenewalModule | null; program: EnrollmentProgram | null;
  frequency: 2 | 3; availability: "weekday" | "weekend";
  baseSessions: 10; redeemedMedicalSessions: number; totalSessions: number;
  usedSessions: number; remainingSessions: number; reservedSessions: number;
  startsAt: string; endsAt: string; timezone: "Asia/Manila";
}>;
/** Eligibility is authoritative only when derived from trusted current package/account state. */
export type RenewalEligibility = Readonly<{
  eligible: boolean; reason: "Expired" | "Exhausted" | "ExpiredAndExhausted" | "TooEarly" | "NoPackage";
}>;
/** Prospective server-owned renewal fee; existing quotes retain their frozen price. */
export type RenewalOffer = Readonly<{
  id: string; version: number; code: RenewalOfferCode; amountDueCentavos: number;
  currency: "PHP"; includesUniform: false; paidSessions: 8; bonusSessions: 2; enabled: boolean;
}>;
/** Safe own progress/catalog; no medical notes, storage keys or private assessment notes. */
export type StudentRenewalProgress = Readonly<{
  studentId: string; retrievedAt: string; currentPackage: RenewalPackage | null;
  currentPackageVersion: number | null; progressVersion: number;
  modules: readonly ModuleProgress[]; eligibility: RenewalEligibility;
  hasPendingPayment: boolean;
  /** A verified Module 3 proceed choice permits a Regular-only renewal; paid eligibility is separate. */
  regularTransitionAvailable?: boolean;
  /** Latest valid Module 1 assessment choice permits repeating without reversing completed progress. */
  repeatModule1Available?: boolean;
  availableMedicalCredits: number; offers: readonly RenewalOffer[];
}>;
/** Student-selected new-package choices; no owner, price, module or credit authority. */
export type CreateRenewalCheckoutRequest = Readonly<{
  operationId: string; offerId: string; offerVersion: number;
  expectedCurrentPackageVersion: number; expectedProgressVersion: number;
  frequency: 2 | 3; availability: "weekday" | "weekend"; program?: EnrollmentProgram;
}>;
/** Immutable quote; credit estimate is not a reservation or an entitlement. */
export type RenewalCheckout = Readonly<{
  id: string; operationId: string; purpose: "RENEWAL"; predecessorPackageId: string;
  currentPackageVersion: number; progressVersion: number; offer: RenewalOffer;
  module: RenewalModule | null; program: EnrollmentProgram | null;
  frequency: 2 | 3; availability: "weekday" | "weekend";
  estimatedMedicalCredits: number; destination: PaymentDestinationSnapshot; createdAt: string;
}>;
/** New exact-full-payment claim; a private Ready receipt is mandatory. */
export type SubmitRenewalPaymentRequest = Readonly<{
  operationId: string; checkoutId: string; method: PaymentMethod;
  amountSentCentavos: number; reference: string; receiptId: string;
}>;
/** Public claim projection, excluding provider URLs, medical text and internal hashes. */
export type RenewalPayment = Readonly<{
  id: string; checkoutId: string; operationId: string; purpose: "RENEWAL";
  version: number; status: PaymentStatus; method: PaymentMethod;
  amountSentCentavos: number; reference: string; receiptId: string;
  createdAt: string; decidedAt: string | null; reason: string | null;
}>;
/** Confirm exact claim version or reject with a required reason; no grant fields accepted. */
export type DecideRenewalPaymentRequest = Readonly<{
  operationId: string; expectedVersion: number; confirmed: true;
}> & (Readonly<{ decision: "CONFIRM" }> | Readonly<{ decision: "REJECT"; reason: string }>);
/** Immutable original activation receipt, independent of a later current-package pointer. */
export type RenewalActivationReceipt = Readonly<{
  id: string; operationId: string; paymentId: string; predecessorPackageId: string;
  package: RenewalPackage; confirmedAt: string;
}>;
/** Terminal decision acknowledgement; rejection never carries an activated package. */
export type RenewalDecisionReceipt = Readonly<{
  operationId: string; payment: RenewalPayment;
}> & (Readonly<{ decision: "CONFIRM"; activation: RenewalActivationReceipt }>
  | Readonly<{ decision: "REJECT"; activation: null }>);
/** Admin-only current confirmation preview; original quote and estimated/current medical totals remain distinct. No medical text. */
export type RenewalDecisionPreview = Readonly<{
  payment: RenewalPayment; checkout: RenewalCheckout; currentPackageId: string;
  currentPackageVersion: number; availableMedicalCredits: number; projectedTotalSessions: number; canConfirm: boolean;
}>;
/** Private receipt status uses existing content routes, never a public provider URL. */
export type RenewalReceiptStatus = Readonly<{
  id: string; checkoutId: string; state: "Uploading" | "Ready" | "Failed" | "CleanupPending";
  mimeType: "image/jpeg" | "image/png"; createdAt: string;
  usable: boolean; retryAfterSeconds: number;
}>;
/** Bounded own immutable paid-cycle/claim history; cursor is opaque and scope-bound server-side. */
export type RenewalHistory = Readonly<{
  studentId: string; retrievedAt: string;
  items: readonly Readonly<{ payment: RenewalPayment; checkout: RenewalCheckout; package: RenewalPackage | null }>[];
  nextCursor: string | null;
}>;
/** Original actor/intent result; absence is not permission to replace an unknown operation. */
export type RenewalOperationResult =
  | Readonly<{ kind: "Checkout"; receipt: RenewalCheckout }>
  | Readonly<{ kind: "Payment"; receipt: RenewalPayment }>
  | Readonly<{ kind: "Module"; receipt: ModuleProgressReceipt }>
  | Readonly<{ kind: "Decision"; receipt: RenewalDecisionReceipt }>;


/** Authorized assessed progress with explicit paid-source/action availability; no automatic completion. */
export type AdminAssessedModule = ModuleProgress & Readonly<{ hasPaidTraining: boolean; canComplete: boolean; canReverse: boolean }>;
/** Bounded Admin-only private assessment history; excludes generic feed, payment references and medical data. */
export type AdminModuleProgressPage = Readonly<{
  studentId: string; enrollmentId: string; retrievedAt: string; modules: readonly AdminAssessedModule[];
  history: readonly Readonly<{ id: string; operationId: string; module: RenewalModule; version: number; action: "COMPLETE" | "REVERSE"; note: string; recordedAt: string }>[];
  nextCursor: string | null;
}>;

/** Bounded Admin selector; only paid Newly White Belt identities needed for assessment. */
export type ModuleStudentPage = Readonly<{ items: readonly Readonly<{ studentId: string; studentName: string }>[]; nextCursor: string | null }>;
/** Own public assessment history; private notes, actor IDs and payment sources are excluded. */
export type StudentModuleProgressPage = Readonly<{ studentId: string; retrievedAt: string; modules: readonly ModuleProgress[];
  history: readonly Readonly<{ id: string; module: RenewalModule; version: number; action: "COMPLETE" | "REVERSE"; recordedAt: string }>[];
  nextCursor: string | null }>;
