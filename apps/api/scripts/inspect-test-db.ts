import { ATTENDANCE_TABLES } from "./helpers/attendance-security.js";
import { RENEWAL_TABLES } from "./helpers/renewal-security.js";
import { Prisma, PrismaClient } from "@prisma/client";

// Fixed disposable endpoint only; never load .env or accept another target/CLI option.
const client = new PrismaClient({ datasources: { db: {
  url: "postgresql://postgres:oak_test_only_admin@127.0.0.1:55432/oak_auth_test",
} }, log: [], errorFormat: "minimal" });
const tables = ["users", "sessions", "audit_logs", "sign_in_attempts", "registration_applications", "registration_decoy_flows",
  "student_profiles", "consent_evidence", "registration_documents", "trial_assessments", "email_deliveries",
  "registration_trial_choices", "trial_slot_operations", "trial_slots", "registration_submission_emails", "trial_slot_change_emails",
  "training_offers", "enrollment_checkouts", "enrollment_payments", "payment_receipts", "student_enrollments", "package_entitlements",
  "payment_outcomes", "payment_outcome_deliveries", "scheduling_age_bands", "scheduling_coaches", "training_areas",
  "scheduling_availability", "group_training_sessions", "session_assignments", "schedule_revisions", "scheduling_operations", "schedule_recipient_events"] as const;

try {
  if (process.argv.length > 2) throw new Error();
  const counts = await client.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const identity = await tx.$queryRaw<Array<{ db: string; role: string; marker: string }>>`
      SELECT current_database() AS db,current_user AS role,name AS marker FROM oak_test_control.marker`;
    if (identity.length !== 1 || identity[0]?.db !== "oak_auth_test" || identity[0]?.role !== "postgres" || identity[0]?.marker !== "oak_auth_test_v1") throw new Error();
    const result: Array<{ table: string; count: string }> = [];
    for (const table of new Set([...tables, ...ATTENDANCE_TABLES, ...RENEWAL_TABLES])) {
      // Identifier comes solely from the fixed inventory above, never user/environment input.
      const rows = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`SELECT count(*) AS count FROM ${Prisma.raw(`public.${table}`)}`);
      if (rows[0]?.count) result.push({ table, count: rows[0].count.toString() });
    }
    return result;
  });
  console.log("Read-only inventory passed: fixed local oak_auth_test and disposable marker verified.");
  console.log(JSON.stringify({ nonemptyTables: counts }, null, 2));
  console.log("No records, roles or migration history changed. Counts do not establish ownership; do not delete or adopt records based on their names.");
} catch {
  console.error("Read-only test database inventory refused or failed. No changes made; do not change the target or reset the database.");
  process.exitCode = 1;
} finally { await client.$disconnect(); }
