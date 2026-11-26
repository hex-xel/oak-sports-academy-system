import type { RenewalOfferCode } from "./renewals.js";
import type { RegistrationStudentType } from "./registration.js";

/** Approved first-enrollment offer shapes; availability is controlled by the server catalog. */
export type EnrollmentOfferCode = "MODULE_1_GROUP" | "EXPERIENCED_GROUP_UNIFORM" | "EXPERIENCED_GROUP_NO_UNIFORM"
  | "EXPERIENCED_ELITE_UNIFORM" | "EXPERIENCED_ELITE_NO_UNIFORM";
/** Manual transfer method, never evidence of settlement. */
export type PaymentMethod = "gcash" | "qr_ph";
/** Published payment states, separate from account approval/package validity. */
export type PaymentStatus = "Pending" | "Confirmed" | "Rejected";
/** Experienced Student program selection; absent on Module 1. */
export type EnrollmentProgram = "kyorugi" | "poomsae" | "mixed";
/** Frozen terms; positive integer PHP centavos, no floating-point monetary equality. */
export type EnrollmentTerms = Readonly<{
  offerCode: EnrollmentOfferCode; studentType: RegistrationStudentType;
  amountDueCentavos: number; currency: "PHP"; includesUniform: boolean;
  paidSessions: 8; bonusSessions: 2; classMinutes: 60 | 90;
}>;
/** Public destination metadata; asset versions identify immutable QR images. */
export type PaymentDestinationSnapshot = Readonly<{
  mode: "synthetic" | "live";
  gcash: Readonly<{ payeeName: string; assetVersion: string }>;
  qrPh: Readonly<{ payeeName: string; assetVersion: string }>;
}>;
/** Server-owned current offer; conveys no enrollment/entitlement. */
export type EnrollmentOffer = EnrollmentTerms & Readonly<{ id: string; version: number; enabled: boolean }>;
/** Student preferences only; no price, balance or authority fields. */
export type CreateEnrollmentCheckoutRequest = Readonly<{
  operationId: string; offerId: string; offerVersion: number;
  frequency: 2 | 3; availability: "weekday" | "weekend"; program?: EnrollmentProgram;
}>;
/** Own immutable checkout receipt; UUIDs alone never authorize access. */
export type EnrollmentCheckout = EnrollmentTerms & Readonly<{
  id: string; frequency: 2 | 3; availability: "weekday" | "weekend";
  program: EnrollmentProgram | null; destination: PaymentDestinationSnapshot; createdAt: string;
}>;
/** Claimed transfer; server compares amount to owned checkout. */
export type SubmitEnrollmentPaymentRequest = Readonly<{
  operationId: string; checkoutId: string; method: PaymentMethod;
  amountSentCentavos: number; reference: string; receiptId?: string;
}>;
/** Curated payment result, excluding private hashes and actor credentials. */
export type EnrollmentPaymentReceipt = Readonly<{
  id: string; checkoutId: string; status: PaymentStatus; version: number;
  method: PaymentMethod; amountSentCentavos: number; reference: string;
  createdAt: string; decidedAt: string | null; reason: string | null;
  receiptId?: string;
}>;
/** Explicit versioned Admin decision, never a Student-selected state. */
export type DecideEnrollmentPaymentRequest = Readonly<{
  operationId: string; expectedVersion: number; decision: "CONFIRM" | "REJECT";
  confirmed: true; reason?: string;
}>;
/** First paid grant; no attendance writer is introduced by this slice. */
export type EnrollmentPackageGrant = Readonly<{
  id: string; enrollmentId: string; startsAt: string; endsAt: string;
  timezone: "Asia/Manila"; totalSessions: 10; usedSessions: 0; remainingSessions: 10;
}>;
/** Durable own in-app payment outcome independent of optional email. */
export type EnrollmentPaymentOutcome = Readonly<{
  id: string; paymentId: string; status: "Confirmed" | "Rejected"; createdAt: string;
  purpose?: "FIRST" | "RENEWAL";
}>;
/** Limited versioned fee edit; no arbitrary entitlement/eligibility settings. */
export type UpdateEnrollmentOfferRequest = Readonly<{
  expectedVersion: number; amountDueCentavos: number; confirmed: true;
}>;

/** Current-account catalog; absent destination disables checkout but preserves history. */
export type EnrollmentCatalog = Readonly<{
  studentId: string; offers: readonly EnrollmentOffer[]; destination: PaymentDestinationSnapshot | null;
  expiredEnrollmentDeadlineAt?: string;
}>;
/** Bounded own history; cursor is an opaque own payment UUID, never a target identity. */
export type EnrollmentPaymentHistory = Readonly<{
  studentId: string; items: readonly EnrollmentPaymentReceipt[]; nextCursor: string | null;
}>;

/** Minimal reconciliation projection; excludes credentials, private digests and unrelated profile fields. */
export type AdminPaymentDetail = Readonly<{
  student: Readonly<{ id: string; name: string; email: string }>;
  payment: EnrollmentPaymentReceipt;
  checkout: EnrollmentCheckout;
  grant: EnrollmentPackageGrant | null;
  delivery: PaymentOutcomeDeliveryStatus | null;
}>;
/** Provider acceptance receipt, never evidence of mailbox delivery; no recipient/token/private lease. */
export type PaymentOutcomeDeliveryStatus = Readonly<{
  id: string; state: "Pending" | "Sent" | "Failed"; attemptCount: number;
  reasonCode: string | null; acceptedAt: string | null;
}>;
/** Current-account durable payment outcomes, independent of optional email availability. */
export type PaymentOutcomeHistory = Readonly<{
  studentId: string; items: readonly EnrollmentPaymentOutcome[]; nextCursor: string | null;
}>;
/** Stable bounded Admin reconciliation page; search is limited to Student names. */
export type AdminPaymentList = Readonly<{ items: readonly AdminPaymentDetail[]; nextCursor: string | null }>;

/** Unified Admin queue row, with the kind selected by the server. */
export type AdminPaymentQueue = Readonly<{
  items: readonly (Pick<AdminPaymentDetail, "student" | "payment"> & { kind: "FIRST" | "RENEWAL" })[];
  nextCursor: string | null;
}>;

/** Admin fee catalog entry covering first enrollment and Group renewals. */
export type AdminTrainingOffer = Omit<EnrollmentOffer, "offerCode"> & { offerCode: EnrollmentOfferCode | RenewalOfferCode };
