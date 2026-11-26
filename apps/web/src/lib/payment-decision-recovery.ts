import type { AdminPaymentDetail } from "@shared/enrollment";

/**
 * Read an authoritative terminal record once after an uncertain Admin decision response.
 * @param paymentId Original fixed target. @param expectedVersion Original reviewed version.
 * @param read One authenticated background GET; must never resend the mutation.
 * @returns Newer terminal detail, or null while still Pending/unrelated/stale.
 * @throws Read failure so the UI retains the original operation for explicit recovery.
 * @remarks A terminal record is authoritative even if another Admin made the decision;
 * this does not claim which operation committed or that an outcome email was delivered.
 */
export async function readRecordedPaymentDecision(paymentId: string, expectedVersion: number,
  read: () => Promise<AdminPaymentDetail>): Promise<AdminPaymentDetail | null> {
  const value = await read();
  return value.payment.id === paymentId && value.payment.version > expectedVersion &&
    ["Confirmed", "Rejected"].includes(value.payment.status) ? value : null;
}
