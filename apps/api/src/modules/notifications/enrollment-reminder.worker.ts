import type { AssessmentEmailSender } from "../../lib/email.js";

/** A scoped claim for one eligible application. The recipient is worker-only. */
export type ReminderClaim = Readonly<{ delivery_id: string; claim_id: string; recipient: string; deadline: Date }>;

/** Restricted database operations required by the one-shot worker. */
export type ReminderStore = Readonly<{
  claim: () => Promise<ReminderClaim | undefined>;
  record: (claim: ReminderClaim, providerId: string | null) => Promise<boolean>;
}>;

const manilaDate = new Intl.DateTimeFormat("en-PH", {
  timeZone: "Asia/Manila", dateStyle: "full", timeStyle: "short",
});

/**
 * Claims and attempts at most ten reminders, one at a time.
 * @param store Database-only claim and record functions. Each call commits independently.
 * @param send Existing transactional email adapter.
 * @returns Aggregate counts suitable for scheduler logs.
 * @throws Database failures so the scheduler can report a failed run.
 */
export async function runEnrollmentReminderBatch(store: ReminderStore, send: AssessmentEmailSender) {
  const counts = { accepted: 0, failed: 0, stale: 0 };
  for (let index = 0; index < 10; index++) {
    const item = await store.claim();
    if (!item) break;
    let providerId: string | null = null;
    try {
      const sent = await send({
        to: item.recipient,
        subject: "Oak Sports Academy enrollment reminder",
        text: `Your enrollment window closes on ${manilaDate.format(item.deadline)} (Manila time).\n\nOpen Oak Sports Academy and go to Training to review your enrollment options. If you have already submitted a payment, wait for the academy to review it.`,
        idempotencyKey: `oak-enrollment-reminder/${item.delivery_id}`,
      });
      providerId = sent.providerId;
    } catch {
      // A failed attempt remains eligible for the scheduled retry while its window is open.
    }
    if (!await store.record(item, providerId)) counts.stale++;
    else if (providerId) counts.accepted++;
    else counts.failed++;
  }
  return counts;
}
