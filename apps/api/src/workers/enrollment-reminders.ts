import {pathToFileURL} from "node:url";
import { PrismaClient } from "@prisma/client";
import { parseReminderEmailEnv } from "../config/registration-env.js";
import { createAssessmentEmailSender } from "../lib/email.js";
import { runEnrollmentReminderBatch, type ReminderClaim } from "../modules/notifications/enrollment-reminder.worker.js";

/** Execute one hosted reminder batch using only the restricted worker role.
 * @returns Resolves after bounded processing; throws on missing configuration, incorrect role or provider/database failure.
 * @remarks Sends eligible reminder mail and records delivery outcomes; always disconnects its private client.
 */
export async function runEnrollmentReminderJob():Promise<void> {
  const url = process.env.ENROLLMENT_REMINDER_DATABASE_URL;
  if (!url) throw new Error("Missing worker database URL.");
  const config = parseReminderEmailEnv();
  const send = createAssessmentEmailSender({
    apiKey: config.apiKey, from: config.from,
    ...(config.testRecipient ? { testRecipient: config.testRecipient } : {}),
  });
  const db = new PrismaClient({ datasources: { db: { url } }, log: [] });
  try {
    const [role] = await db.$queryRaw<Array<{ allowed: boolean }>>`SELECT
      (current_user = 'oak_reminder_runner' AND pg_has_role(current_user, 'oak_reminder_worker', 'USAGE')) AS allowed`;
    if (!role?.allowed) throw new Error("Wrong worker database role.");
    const counts = await runEnrollmentReminderBatch({
      claim: async () => (await db.$queryRaw<ReminderClaim[]>`SELECT * FROM
        public.oak_claim_enrollment_reminder(${config.testRecipient ?? null}::text)`)[0],
      record: async (claim, provider) => (await db.$queryRaw<Array<{ saved: boolean }>>`SELECT
        public.oak_record_enrollment_reminder(${claim.delivery_id}::uuid,
          ${claim.claim_id}::uuid, ${provider}::text) AS saved`)[0]?.saved === true,
    }, send);
    console.log("Enrollment reminder batch complete.", counts);
  } finally {
    await db.$disconnect();
  }
}

// Importing the compiled worker for artifact validation must never send mail or connect.
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 void runEnrollmentReminderJob().catch(()=>{console.error("Enrollment reminder batch failed. Check worker configuration and database migration.");process.exitCode=1;});
}
