const retentionMs = 30 * 24 * 60 * 60 * 1000;
/** Fictional effective expiry in Manila time. */
export const expiredAt = Date.parse("2026-11-17T14:24:00+08:00");

/**
 * Evaluate an isolated synthetic retention scenario.
 * @param {{ now: number, effectiveExpiry: number | null, pendingPayment?: boolean, enrolled?: boolean,
 * disputed?: boolean, legalHold?: boolean, noticeRequired?: boolean, noticeSent?: boolean }} input Fictional case.
 * @returns {string} Eligibility or hold reason.
 */
export function reviewEligibility({ now, effectiveExpiry, pendingPayment = false, enrolled = false,
  disputed = false, legalHold = false, noticeRequired = false, noticeSent = false }) {
  if (enrolled) return "Enrolled";
  if (pendingPayment) return "Payment awaiting review";
  if (disputed) return "Payment dispute";
  if (legalHold) return "Legal hold";
  if (noticeRequired && !noticeSent) return "Required notice unconfirmed";
  if (effectiveExpiry === null) return "Effective expiry unconfirmed";
  if (now < effectiveExpiry + retentionMs) return "Retention period in progress";
  return "Ready for Admin review";
}

/** Synthetic time used to evaluate the default scenarios. */
export const boundary = expiredAt + retentionMs;
/** Synthetic scenarios and expected outcomes shared by the CLI and Admin rehearsal. */
export const examples = [
  { label: "Just before 30 days", now: boundary - 1, expected: "Retention period in progress" },
  { label: "Exactly 30 days", now: boundary, expected: "Ready for Admin review" },
  { label: "Timely payment pending", pendingPayment: true, expected: "Payment awaiting review" },
  { label: "Enrollment confirmed", enrolled: true, expected: "Enrolled" },
  { label: "Payment disputed", disputed: true, expected: "Payment dispute" },
  { label: "Legal hold", legalHold: true, expected: "Legal hold" },
  { label: "Late rejection notice unconfirmed", noticeRequired: true, expected: "Required notice unconfirmed" },
  { label: "No recorded effective expiry", effectiveExpiry: null, expected: "Effective expiry unconfirmed" },
];
