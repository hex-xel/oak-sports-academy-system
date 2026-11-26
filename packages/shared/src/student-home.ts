import type { RegistrationStudentType } from "./registration.js";
import type { EnrollmentTerms, EnrollmentProgram } from "./enrollment.js";
import type { RenewalOfferCode } from "./renewals.js";
import type { OwnScheduledSession } from "./scheduling.js";

/** Server-recognized request activity; initial loads never renew idle expiry. */
export type StudentHomeActivity = "background" | "interactive";

/** No value is recorded; classification/approval alone grants neither belt nor paid package. */
export type StudentHomeUnrecorded = Readonly<{ availability: "not-recorded"; value: null }>;

/** A downstream source is not implemented, distinct from a recorded zero/empty balance. */
export type StudentHomeUnsupported = Readonly<{ availability: "not-supported"; value: null }>;

/** Stored confirmed package snapshot; status is evaluated against retrievedAt, end exclusive. */
export type StudentHomePaidPackage = Omit<EnrollmentTerms, "offerCode"> & Readonly<{
  offerCode: EnrollmentTerms["offerCode"] | RenewalOfferCode;
  id: string; frequency: 2 | 3; availability: "weekday" | "weekend"; program: EnrollmentProgram | null;
  startsAt: string; endsAt: string; timezone: "Asia/Manila"; status: "active" | "expired" | "not-started";
}>;
/** Actual recorded balance; unused expired sessions are retained and never presented as current entitlement. */
export type StudentHomeBalance = Readonly<{ packageId: string; total: number; used: number; remaining: number }>;

/**
 * Curated own-account Home wire snapshot; excludes credentials and private profile fields.
 * Identity is session-derived. Greeting is nonempty and at most 200 characters;
 * type is null for missing registration. Confirmed package/balance are recorded;
 * belt/module progression remain unavailable; next session is an own published assignment.
 */
export type StudentHomeSnapshot = Readonly<{
  student: Readonly<{
    id: string;
    greetingName: string;
    studentType: RegistrationStudentType | null;
  }>;
  profileStatus: "recorded" | "not-recorded";
  belt: StudentHomeUnrecorded;
  trainingPackage: StudentHomeUnsupported | StudentHomeUnrecorded | Readonly<{ availability: "recorded"; value: StudentHomePaidPackage }>;
  sessionBalance: StudentHomeUnsupported | StudentHomeUnrecorded | Readonly<{ availability: "recorded"; value: StudentHomeBalance }>;
  moduleProgress: StudentHomeUnsupported;
  nextSession: StudentHomeUnsupported | StudentHomeUnrecorded | Readonly<{ availability: "recorded"; value: OwnScheduledSession }>;
  retrievedAt: string;
}>;
