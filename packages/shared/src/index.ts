/**
 * @file packages/shared/src/index.ts
 * Single entry point for the shared package.
 *
 * Only types and pure utility functions belong here — no Node.js built-ins,
 * no browser APIs, no expo-specific imports. This package is consumed by
 * apps/api (Node) and apps/mobile (React Native), so it must remain
 * environment-agnostic.
 *
 * Shared authentication wire types exclude internal database/session material.
 */

export const SHARED_VERSION = "0.0.1";
export { manilaCalendar, isTrialDateAllowed } from "./manila-calendar.js";

export type { EnrollmentOfferCode, PaymentMethod, PaymentStatus, EnrollmentProgram,
  EnrollmentTerms, PaymentDestinationSnapshot, EnrollmentOffer, AdminTrainingOffer, CreateEnrollmentCheckoutRequest,
  EnrollmentCheckout, SubmitEnrollmentPaymentRequest, EnrollmentPaymentReceipt,
  DecideEnrollmentPaymentRequest, EnrollmentPackageGrant, EnrollmentPaymentOutcome,
  UpdateEnrollmentOfferRequest, EnrollmentCatalog, EnrollmentPaymentHistory, AdminPaymentDetail, AdminPaymentList, AdminPaymentQueue,
  PaymentOutcomeDeliveryStatus, PaymentOutcomeHistory } from "./enrollment.js";

export type { StudentHomeActivity, StudentHomeUnrecorded, StudentHomeUnsupported, StudentHomePaidPackage, StudentHomeBalance,
  StudentHomeSnapshot } from "./student-home.js";

export { PERMISSIONS, ROLE_PERMISSIONS, permissionsForRole, hasPermissions } from "./permissions.js";
export type { AcademyRole } from "./permissions.js";
export { ERROR_CODES, VALIDATION_FIELDS, isErrorCode } from "./error-codes.js";
export type { ErrorCode, ValidationField, ApiErrorResponse } from "./error-codes.js";
export type { AuthAccountStatus, UserSummary, LoginRequest, LoginResponse, SessionResponse, LogoutResponse,
  AdminLoginResponse, AdminSessionResponse } from "./auth-types.js";
export type { RegistrationStudentType, RegistrationStatus, RegistrationStartRequest,
  RegistrationStartResponse, RegistrationVerifyRequest, RegistrationVerifyResponse,
  RegistrationResendRequest, RegistrationResendResponse, RegistrationAgreementsRequest,
  RegistrationAgreementsResponse, RegistrationGuardian, RegistrationProfile,
  RegistrationSubmitRequest, RegistrationReceipt, RegistrationProgressResponse,
  RegistrationDocumentSlot, RegistrationDocumentResponse, RegistrationTrialSlot } from "./registration.js";
export type { AdminRegistrationListItem, AdminRegistrationListResponse,
  AdminRegistrationDetail, AdminDocumentSignedUrlResponse,
  AssessmentDeliveryState, NotificationRetryResponse,
  ScheduleTrialRequest, ScheduleTrialResponse,
  AssessmentDecisionRequest, AssessmentDecisionResponse, FreeTrialAssessmentRating,
  FreeTrialAssessmentResult, FreeTrialTrainingRecommendation, StudentFreeTrialResult } from "./assessment.js";

export type { TrainingSessionStatus, SchedulingAgeBandCode, ScheduledTrainingKind, ScheduledProgram,
  ScheduleChangeKind, OwnScheduledSession, StudentSchedulePage, ScheduleChange, ScheduleChangePage,
  SchedulingResource, SchedulingBand, SchedulingAvailability, SchedulingConfigurationReceipt, SchedulingAvailabilityPairReceipt, SchedulingDraftReceipt, SchedulingPublicationReceipt, SchedulingChangeReceipt, SchedulingCandidatePage, AdminSchedulingWorkspace, AdminScheduleAssignment, AdminTrainingSession,
  AdminSchedulePage, WeeklyScheduleRecommendation, CreateTrainingSessionRequest, UpdateTrainingSessionRequest, PublishTrainingSessionRequest,
  CancelTrainingSessionRequest, SchedulingIssue, SchedulingMutationReceipt } from "./scheduling.js";

export type { AttendanceMark, AttendanceFilter, AbsenceRequestState, MedicalCreditState,
  AttendanceMarkChange, MarkAttendanceRequest, SubmitAbsenceExplanationRequest, AbsenceSubmissionReceipt,
  DecideAbsenceRequest, AttendancePackageBalance, AttendanceMarkReceipt } from "./attendance.js";
export type { AdminAttendanceSession, AdminAttendancePage, AdminAttendanceStudent, AdminAttendanceDetail } from "./attendance.js";
export type { OwnAttendanceSession, OwnAttendancePage, OwnAttendanceSummary, OwnAbsenceRequest, OwnAbsenceRequestDetail } from "./attendance.js";
export type { AdminAbsenceSummary, AdminAbsencePage, AdminAbsenceDetail, AbsenceDecisionReceipt } from "./attendance.js";
export type { RenewalModule, TrainingPaymentPurpose, RenewalOfferCode, ModuleProgress, CompleteModuleRequest,
  ReverseModuleCompletionRequest, ModuleProgressReceipt, AdminAssessedModule, AdminModuleProgressPage, RenewalPackage, RenewalEligibility, RenewalOffer,
  StudentRenewalProgress, CreateRenewalCheckoutRequest, RenewalCheckout, SubmitRenewalPaymentRequest,
  RenewalPayment, DecideRenewalPaymentRequest, RenewalActivationReceipt, RenewalDecisionReceipt, RenewalDecisionPreview,
  RenewalReceiptStatus, RenewalHistory, RenewalOperationResult } from "./renewals.js";

export type { ModuleStudentPage, StudentModuleProgressPage } from "./renewals.js";

export type { Module3Result, RecordModule3Evaluation, ConfirmYellowBeltPromotion, Module3Attempt, YellowBeltPromotion } from "./module-3.js";
export type { StudentProfileContact, StudentProfileSnapshot } from "./student-profile.js";
export type { AdminStudentSummary, AdminStudentPage } from "./admin-students.js";
export type {ProfilePhotoSaveReceipt,ProfilePhotoAttempt,ProfilePhotoDecision} from "./profile-photo.js";
export type {InitialWhiteBeltAward,RecordedBeltPromotion,StudentBeltRecord,InitialBeltNotification} from "./belts.js";
export {MODULE_EVALUATION_CHECKLIST_VERSION,MODULE_EVALUATION_CHECKLISTS,moduleEvaluationGuidance} from "./module-evaluations.js";
export type {RecordModule3ChecklistRequest,AdminModule3ChecklistContext} from "./module-evaluations.js";
export type {EvaluationModule,ModuleEvaluationResult,ModuleEvaluationCriterion,RecordModuleChecklistRequest,ModuleEvaluationGuidance,
  OwnModuleChecklistResult,OwnModuleChecklistPage,ModuleChecklistReceipt,AdminModuleChecklistAvailability,AdminModuleChecklistPage,
  ModuleNextStep,ChooseModuleNextStepRequest,ModuleNextStepReceipt,OwnModuleNextStep} from "./module-evaluations.js";

export * from "./churn.js";
