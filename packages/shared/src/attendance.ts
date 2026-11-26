/** Explicit attendance choice; an absent current record projects Unmarked/version zero. */
export type AttendanceMark = "Unmarked" | "Present" | "Absent";
/** Own history filter; summary totals are computed before this filter. */
export type AttendanceFilter = "all" | "present" | "absent" | "unmarked";
/** Current decision is distinct from whether its absence episode was superseded. */
export type AbsenceRequestState = "Pending" | "Approved" | "Rejected";
/** Current medical-credit state; Redeemed is terminal even after its source attendance is corrected. */
export type MedicalCreditState = "Available" | "Void" | "Redeemed";
/** One versioned assignment choice; source ownership and correction rules are server-checked. */
export type AttendanceMarkChange = Readonly<{
  assignmentId: string; expectedAttendanceVersion: number; mark: AttendanceMark; correctionReason?: string;
}>;
/** Atomic Admin batch; clients cannot submit debit, package, Student or actor identity. */
export type MarkAttendanceRequest = Readonly<{
  operationId: string; expectedSessionVersion: number; confirmed: true; changes: readonly AttendanceMarkChange[];
}>;
/** Own explanation for a current Absent episode; evidence must be Ready and owned. */
export type SubmitAbsenceExplanationRequest = Readonly<{
  operationId: string; expectedAttendanceVersion: number; explanation: string; evidenceId?: string;
}>;
/** Immutable own submission acknowledgment; current review/correction state comes from request detail. */
export type AbsenceSubmissionReceipt = Readonly<{
  studentId: string; operationId: string; requestId: string; attendanceId: string; attendanceVersion: number;
  version: number; state: "Pending"; submittedAt: string;
}>;
/** Explicit Admin medical decision; approving never refunds the original package. */
export type DecideAbsenceRequest = Readonly<{
  operationId: string; expectedRequestVersion: number; expectedAttendanceVersion: number;
  decision: "ApproveMedical" | "Reject"; reason: string; confirmed: true;
}>;
/** Curated balance for one historical source package, without private accounting internals. */
export type AttendancePackageBalance = Readonly<{
  totalSessions: number; usedSessions: number; remainingSessions: number; unconsumedReservations: number;
}>;
/** Original actor-bound marking receipt; no medical text or private evidence key. */
export type AttendanceMarkReceipt = Readonly<{
  operationId: string; sessionId: string; sessionVersion: number;
  changes: readonly Readonly<{
    assignmentId: string; attendanceId: string; version: number; mark: AttendanceMark;
    revisionId: string; entryId: string; medicalCreditRevisionId: string | null;
    debitDelta: -1 | 0 | 1; balance: AttendancePackageBalance; medicalCreditState: MedicalCreditState | null;
  }>[];
}>;

/** Published class summary for one Manila day; attendance opens at the recorded start. */
export type AdminAttendanceSession = Readonly<{
  id: string; version: number; status: "Published"; startsAt: string; endsAt: string; timezone: "Asia/Manila";
  trainingKind: "module-1-group" | "module-2-group" | "experienced-group" | "experienced-elite"; program: "kyorugi" | "poomsae" | "mixed" | null;
  coachName: string; areaName: string; canMark: boolean;
  counts: Readonly<{ total: number; present: number; absent: number; unmarked: number }>;
}>;
/** Stable bounded Admin day page; cursors are scoped to date and saved start/id. */
export type AdminAttendancePage = Readonly<{
  date: string; timezone: "Asia/Manila"; retrievedAt: string;
  items: readonly AdminAttendanceSession[]; nextCursor: string | null;
}>;
/** Selected started published assignment; excludes contact, document and medical explanation data. */
export type AdminAttendanceStudent = Readonly<{
  assignmentId: string; studentId: string; studentName: string; entitlementId: string;
  attendanceId: string | null; attendanceVersion: number; mark: AttendanceMark;
  balance: AttendancePackageBalance; medicalCreditState: MedicalCreditState | null;
}>;
/** Curated started-class roster; eligibility comes from its historical paid source, not current profile/preferences. */
export type AdminAttendanceDetail = Readonly<{
  retrievedAt: string; session: AdminAttendanceSession; roster: readonly AdminAttendanceStudent[];
}>;

/** Safe own class history; current explanation state has no text, actor or storage key. */
export type OwnAttendanceSession = Readonly<{
  assignmentId: string; sessionId: string; startsAt: string; endsAt: string;
  timezone: "Asia/Manila"; trainingKind: "module-1-group" | "module-2-group" | "experienced-group" | "experienced-elite";
  program: "kyorugi" | "poomsae" | "mixed" | null; coachName: string; areaName: string;
  attendanceId: string | null; attendanceVersion: number; mark: AttendanceMark;
  request: Readonly<{ id: string; version: number; state: AbsenceRequestState }> | null;
  medicalCreditState: MedicalCreditState | null;
  /** Latest closed-episode request; optional for compatibility with a pre-T020 server. */
  previousRequestId?: string | null;
}>;
/** Own descending start/session/assignment page, scoped to owner/range/filter. */
export type OwnAttendancePage = Readonly<{
  studentId: string; from: string; to: string; filter: AttendanceFilter;
  timezone: "Asia/Manila"; retrievedAt: string; items: readonly OwnAttendanceSession[]; nextCursor: string | null;
}>;
/** Range counts before history filtering; balance is the original first package's current projection. */
export type OwnAttendanceSummary = Readonly<{
  studentId: string; from: string; to: string; timezone: "Asia/Manila"; retrievedAt: string;
  availability: "not-enrolled" | "no-records" | "records";
  present: number; absent: number; unmarked: number; markedCount: number; attendanceRate: number | null;
  balance: AttendancePackageBalance | null; availableMedicalCredits: number;
}>;
/** One own explanation version and safe reviewer feedback; private file access remains separately authorized. */
export type OwnAbsenceRequest = Readonly<{
  id: string; version: number; state: AbsenceRequestState; explanation: string; createdAt: string; supersededAt: string | null;
  evidence: Readonly<{ id: string; mimeType: "image/jpeg" | "image/png"; byteSize: number }> | null;
  decision: Readonly<{ decision: "ApproveMedical" | "Reject"; reason: string; createdAt: string }> | null;
}>;
/** Own selected request and bounded same-episode version history; no classmates, hashes or file keys. */
export type OwnAbsenceRequestDetail = Readonly<{
  studentId: string; retrievedAt: string; attendanceId: string; attendanceVersion: number; mark: AttendanceMark;
  request: OwnAbsenceRequest; history: readonly OwnAbsenceRequest[]; nextCursor: string | null;
  /** Current class credit, separate from the historical decision; absent on older servers. */
  medicalCreditState?: MedicalCreditState | null;
}>;
/** Minimal Admin queue row; explanation/evidence content is fetched only for the selected request. */
export type AdminAbsenceSummary = Readonly<{
  id: string; studentId: string; studentName: string; attendanceId: string; attendanceVersion: number; requestVersion: number;
  state: AbsenceRequestState; superseded: boolean; startsAt: string; endsAt: string; coachName: string; submittedAt: string;
}>;
/** Latest current-episode queue with actor/filter-scoped opaque keyset cursor. */
export type AdminAbsencePage = Readonly<{ state: AbsenceRequestState; retrievedAt: string; items: readonly AdminAbsenceSummary[]; nextCursor: string | null }>;
/** Selected Admin medical review; current package/credit state is separate from historical request text. */
export type AdminAbsenceDetail = Readonly<{
  retrievedAt: string; summary: AdminAbsenceSummary; request: OwnAbsenceRequest; history: readonly OwnAbsenceRequest[]; nextCursor: string | null;
  canDecide: boolean; balance: AttendancePackageBalance; medicalCreditState: MedicalCreditState | null;
}>;
/** Original actor-bound decision receipt. AlreadyRedeemed references the existing credit/version with no new revision; earlier Available acknowledgements stay immutable. */
export type AbsenceDecisionReceipt = Readonly<{
  operationId: string; requestId: string; decisionId: string; attendanceId: string; attendanceVersion: number; requestVersion: number;
  decision: "ApproveMedical" | "Reject"; state: "Approved" | "Rejected"; creditId: string | null; creditRevisionId: string | null;
  creditVersion: number | null; medicalCreditState: "Available" | "AlreadyRedeemed" | null; decidedAt: string;
}>;
