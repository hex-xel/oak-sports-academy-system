import { randomUUID } from "node:crypto";
import type { AssessmentEmailSender, AssessmentNotificationMessage } from "../../lib/email.js";
import type { AssessmentNotificationDatabase } from "./notifications.service.js";

/** Immutable private schedule-change message projection. */
export type TrialChangeEmail = {
  id: string; recipient: string; applicant: string;
  old_start: Date; old_end: Date; new_start: Date; new_end: Date; confirmed: boolean;
};

/** Compose only saved old/new schedule snapshots; an unconfirmed application stays unconfirmed. */
export function composeTrialChangeEmail(row: TrialChangeEmail): AssessmentNotificationMessage {
  const format = (date: Date) => new Intl.DateTimeFormat("en-PH", { timeZone: "Asia/Manila", dateStyle: "full", timeStyle: "short" }).format(date);
  return {
    to: row.recipient, idempotencyKey: `trial-change/${row.id}`,
    subject: "Oak Sports Academy — Trial Assessment Schedule Changed",
    text: `Hello ${row.applicant},\n\nThe academy changed your free trial assessment schedule.\n\n` +
      `Previous: ${format(row.old_start)} – ${format(row.old_end)}\nNew: ${format(row.new_start)} – ${format(row.new_end)}\nTimezone: Asia/Manila (UTC+08:00)\n\n` +
      (row.confirmed ? "Your assessment remains confirmed for the new schedule." : "Your application is still awaiting Admin schedule confirmation. We will email you when it is confirmed.") +
      "\n\nIf you cannot attend the new schedule, please contact the academy.\n\nOak Sports Academy Admissions Team",
  };
}

/** Dispatch at most ten claimed messages outside database transactions; retries keep the same key. */
export async function sendTrialChangeEmails(database: AssessmentNotificationDatabase, ids: readonly string[], sender: AssessmentEmailSender) {
  if (ids.length > 10) throw new Error("Trial change dispatch exceeds slot capacity.");
  await Promise.allSettled(ids.map(async id => {
    const lease = randomUUID();
    const [row] = await database(tx => tx.$queryRaw<TrialChangeEmail[]>`
      SELECT * FROM public.oak_trial_change_email_claim(${id}::uuid,${lease}::uuid)`);
    if (!row) return;
    let provider: string | null = null;
    try { provider = (await sender(composeTrialChangeEmail(row))).providerId; }
    catch { /* The saved schedule stays committed; failed messages remain retryable. */ }
    await database(tx => tx.$executeRaw`
      SELECT public.oak_trial_change_email_result(${id}::uuid,${lease}::uuid,${provider}::text)`);
  }));
}
