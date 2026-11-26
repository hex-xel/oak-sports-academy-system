import type { AssessmentNotificationMessage } from "../../lib/email.js";

/** Private committed receipt projection; never returned in the registration HTTP response. */
export type SubmissionEmailContext = { recipient: string; applicant: string; starts_at: Date; ends_at: Date;
  /** Set only from the committed automatic-scheduling snapshot; absent preserves historical email semantics. */
  automatically_scheduled?: boolean };

/**
 * Compose a committed Manila schedule using its immutable scheduling semantics.
 * @param applicationId Stable delivery identity. @param context Trusted committed schedule/message snapshot.
 * @returns Transactional email; automatic scheduling uses a distinct provider key from legacy receipts.
 * @remarks Legacy callers retain original subject/text/key. This flag never schedules an assessment itself.
 */
export function composeSubmissionEmail(applicationId: string, context: SubmissionEmailContext): AssessmentNotificationMessage {
  const format = (date: Date) => new Intl.DateTimeFormat("en-PH", {
    timeZone: "Asia/Manila", dateStyle: "full", timeStyle: "short",
  }).format(date);
  return {
    to: context.recipient,
    idempotencyKey: `${context.automatically_scheduled ? "registration-scheduled" : "registration-submitted"}/${applicationId}`,
    subject: context.automatically_scheduled ? "Oak Sports Academy — Free Trial Scheduled" : "Oak Sports Academy — Registration Received",
    text: `Hello ${context.applicant},\n\n${context.automatically_scheduled ? "Your registration has been received and your free trial assessment is scheduled." : "Your registration has been received."}\n\n` +
      `Your selected free trial assessment schedule:\nStart: ${format(context.starts_at)}\nEnd: ${format(context.ends_at)}\nTimezone: Asia/Manila (UTC+08:00)\n\n` +
      (context.automatically_scheduled ? "Please attend your scheduled assessment. Registration approval will follow the assessment result."
        : "This schedule is awaiting Admin confirmation. We will email you when the academy confirms your schedule.") + "\n\nOak Sports Academy Admissions Team",
  };
}
