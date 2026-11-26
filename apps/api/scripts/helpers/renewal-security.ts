import { createHash } from "node:crypto";
import { matchesMigrationLineEndings } from "./migration-checksum.js";
import { readFileSync } from "node:fs";
import type { PrismaClient } from "@prisma/client";
import type { MigrationHistoryRow } from "./enrollment-migration-history.js";

/** Feature007 migrations have no failed-attempt/recovery exception. */
export const RENEWAL_MIGRATIONS = ["20261114090400_module_progress_foundation", "20261114090500_renewal_package_foundation",
  "20261114090600_medical_credit_redemption_foundation", "20261114090700_renewal_private_guard_acl", "20261114090800_current_package_reads", "20261114090900_current_package_booking", "20261114091000_scheduling_assignment_alias", "20261114091100_scheduling_availability_duplicates", "20261114091200_scheduling_available_candidates", "20261115090000_module_progress_workflow", "20261115090100_module_progress_views", "20261115090200_module_picker_name_grant", "20261115090300_renewal_quotes", "20261115090400_renewal_receipts", "20261115090500_renewal_pending_payments", "20261115090600_renewal_payment_history", "20261115090700_renewal_decision_backend", "20261115090800_redeemed_attendance_corrections", "20261115090900_renewal_training_fees", "20261115091000_restore_absence_evidence_retirement"] as const;
/** Explicitly registered new/renewal record inventories; order is not a deletion instruction. */
export const RENEWAL_TABLES = ["medical_credit_redemptions", "module_progress_revisions", "module_progress_operations", "module_progress",
  "renewal_activations", "renewal_checkout_context", "enrollment_current_package", "enrollment_checkouts", "enrollment_payments", "package_entitlements"] as const;
/** Fixed fixture registry keys; no request can introduce a table or SQL identifier. */
export type RenewalTable = typeof RENEWAL_TABLES[number];
type CatalogClient = Pick<PrismaClient, "$queryRaw">;

function migrationSql(name: string): string {
  return readFileSync(new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8");
}

/**
 * Verify Feature007 successful migration bytes, allowing LF/CRLF conversion, and refuse all unresolved/rolled-back Feature007 attempts.
 * @param rows Prisma history already validated as an exact reviewed prefix by validateEnrollmentHistory.
 * @returns Nothing for unchanged successfully applied Feature007 migrations (pending ones are allowed).
 * @throws Static safe error for changed/failed/duplicate Feature007 rows. Reads reviewed local SQL only; no DB mutation.
 */
export function checkRenewalMigrationHistory(rows: readonly MigrationHistoryRow[]): void {
  const seen = new Set<string>();
  for (const row of rows.filter(row => (RENEWAL_MIGRATIONS as readonly string[]).includes(row.migration_name))) {
    const sql = readFileSync(new URL(`../../prisma/migrations/${row.migration_name}/migration.sql`, import.meta.url));
    if (!row.finished_at || row.rolled_back_at || row.applied_steps_count !== 1 || !matchesMigrationLineEndings(sql, row.checksum) || seen.has(row.migration_name)) {
      throw new Error(`Renewal migration history requires owner review for ${row.migration_name}.`);
    }
    seen.add(row.migration_name);
  }
}

type FunctionRule = { file: string; owner: string; definer: boolean; runtime: boolean; args: number };
function functions(): Record<string, FunctionRule> {
  const rules: Record<string, FunctionRule> = {};
  const add = (names: string[], file: string, owner = "postgres", definer = false, runtime = false, args = 0) => {
    for (const name of names) rules[name] = { file, owner, definer, runtime, args };
  };
  add(["oak_synthetic_churn_assessment"], "20261125090000_synthetic_churn_workflow", "oak_enrollment_owner", true, false, 1);
  add(["oak_synthetic_churn_read"], "20261125090000_synthetic_churn_workflow", "oak_enrollment_owner", true, true, 0);
  add(["oak_synthetic_churn_write"], "20261125090200_synthetic_churn_receipt_scope", "oak_enrollment_owner", true, true, 5);
  add(["oak_synthetic_churn_operation"], "20261125090000_synthetic_churn_workflow", "oak_enrollment_owner", true, true, 1);
  add(["oak_guard_module_history", "oak_guard_module_progress", "oak_guard_module_revision", "oak_check_module_sequence", "oak_check_module_operation"], RENEWAL_MIGRATIONS[0]);
  add(["oak_guard_renewal_history", "oak_guard_current_package", "oak_guard_renewal_context", "oak_initialize_first_package_pointer", "oak_guard_enrollment_records"], RENEWAL_MIGRATIONS[1]);
  add(["oak_guard_renewal_context"], "20261120091300_elite_renewal_quotes");
  add(["oak_check_renewal_consistency"], RENEWAL_MIGRATIONS[1], "oak_enrollment_owner", true);
  add(["oak_renewal_offer_defaults"], RENEWAL_MIGRATIONS[1], "oak_enrollment_owner");
  add(["oak_guard_attendance_history", "oak_guard_attendance_usage"], "20261113090000_attendance_foundation");
  add(["oak_guard_medical_redemption_revision", "oak_guard_absence_projection"], RENEWAL_MIGRATIONS[2]);
  add(["oak_check_medical_redemption"], RENEWAL_MIGRATIONS[2], "oak_attendance_owner", true);
  for (const [name, args, runtime] of [["oak_enrollment_offers", 0, true], ["oak_enrollment_checkout", 7, true],
    ["oak_enrollment_submit", 5, false], ["oak_payment_decide", 6, true], ["oak_training_offers", 0, true],
    ["oak_training_fee", 4, true], ["oak_payment_receipt_stage", 4, true], ["oak_enrollment_submit_with_receipt", 6, true]] as const) {
    add([name], RENEWAL_MIGRATIONS[1], "oak_enrollment_owner", true, runtime, args);
  }
  // The enrollment cutoff changes these two bodies while preserving their ACLs.
  add(["oak_enrollment_checkout"], "20261120091200_elite_checkout_terms", "oak_enrollment_owner", true, true, 7);
  add(["oak_enrollment_submit"], "20261117090300_first_enrollment_cutoff", "oak_enrollment_owner", true, false, 5);
  // T022 revises the existing Admin-only functions without changing their ACLs.
  add(["oak_training_offers"], "20261121090700_elite_offer_defaults", "oak_enrollment_owner", true, true, 0);
  add(["oak_elite_offer_defaults"], "20261121090700_elite_offer_defaults", "oak_enrollment_owner", false, false, 0);
  add(["oak_enrollment_offers"], "20261121090700_elite_offer_defaults", "oak_enrollment_owner", true, true, 0);
  add(["oak_training_fee"], "20261121090500_elite_training_fees", "oak_enrollment_owner", true, true, 4);
  add(["oak_current_paid_package"], RENEWAL_MIGRATIONS[4], "oak_enrollment_owner", true, true);
  add(["oak_attendance_student_summary"], RENEWAL_MIGRATIONS[4], "oak_attendance_owner", true, true, 2);
  add(["oak_schedule_paid_source"], RENEWAL_MIGRATIONS[5], "oak_enrollment_owner", true, false, 1);
  add(["oak_schedule_paid_module"], "20261121090800_scheduling_paid_module", "oak_enrollment_owner", true, false, 1);
  add(["oak_schedule_module_candidate"], "20261121090900_scheduling_module_identity", "oak_scheduling_owner", false, false, 9);
  add(["oak_schedule_candidate"], RENEWAL_MIGRATIONS[5], "oak_scheduling_owner", false, false, 8);
  add(["oak_schedule_typed_candidate"], "20261120091400_elite_schedule_foundation", "oak_scheduling_owner", false, false, 9);
  add(["oak_schedule_elite_draft"], "20261121090000_elite_draft_writes", "oak_scheduling_owner", false, false, 4);
  add(["oak_schedule_elite_publish"], "20261121090100_elite_publish_writes", "oak_scheduling_owner", false, false, 4);
  add(["oak_schedule_elite_snapshot"], "20261121090200_elite_session_changes", "oak_scheduling_owner", false, false, 3);
  add(["oak_schedule_elite_revise"], "20261121090200_elite_session_changes", "oak_scheduling_owner", false, false, 6);
  add(["oak_schedule_elite_cancel"], "20261121090200_elite_session_changes", "oak_scheduling_owner", false, false, 5);
  for (const [name, args] of [["oak_schedule_recommendation_inputs", 2], ["oak_schedule_draft", 4], ["oak_schedule_publish", 4], ["oak_schedule_revise", 6], ["oak_schedule_cancel", 5]] as const) {
    add([name], RENEWAL_MIGRATIONS[5], "oak_scheduling_owner", true, true, args);
  }
  add(["oak_attendance_mark"], RENEWAL_MIGRATIONS[5], "oak_attendance_owner", true, true, 2);
  add(["oak_schedule_draft"], RENEWAL_MIGRATIONS[6], "oak_scheduling_owner", true, true, 4);
  add(["oak_schedule_revise"], RENEWAL_MIGRATIONS[6], "oak_scheduling_owner", true, true, 6);
  add(["oak_schedule_configure"], RENEWAL_MIGRATIONS[7], "oak_scheduling_owner", true, true, 5);
  add(["oak_schedule_available"], RENEWAL_MIGRATIONS[8], "oak_scheduling_owner", true, true, 4);
  add(["oak_check_module_sequence", "oak_check_module_operation"], RENEWAL_MIGRATIONS[9], "oak_enrollment_owner", true);
  add(["oak_module_dependencies"], RENEWAL_MIGRATIONS[9], "oak_enrollment_owner", false, false, 3);
  add(["oak_module_summary"], RENEWAL_MIGRATIONS[9], "oak_enrollment_owner", false, false, 1);
  add(["oak_module_audit"], RENEWAL_MIGRATIONS[9], "oak_enrollment_owner", false, false, 3);
  add(["oak_module_change"], RENEWAL_MIGRATIONS[9], "oak_enrollment_owner", true, true, 7);
  add(["oak_module_read"], RENEWAL_MIGRATIONS[9], "oak_enrollment_owner", true, true, 3);
  add(["oak_module_operation"], RENEWAL_MIGRATIONS[9], "oak_enrollment_owner", true, true, 1);
  add(["oak_module_students"], RENEWAL_MIGRATIONS[10], "oak_enrollment_owner", true, true, 3);
  add(["oak_module_self"], RENEWAL_MIGRATIONS[10], "oak_enrollment_owner", true, true, 2);
  add(["oak_renewal_preview_counts"], RENEWAL_MIGRATIONS[12], "oak_attendance_owner", true, false, 0);
  add(["oak_renewal_offer_defaults"], "20261121090700_elite_offer_defaults", "oak_enrollment_owner", false, false, 0);
  add(["oak_renewal_state"], "20261122090300_completed_module_training_formats", "oak_enrollment_owner", false, false, 0);
  add(["oak_renewal_quote_receipt","oak_renewal_quote_audit"], RENEWAL_MIGRATIONS[12], "oak_enrollment_owner", false, false, 1);
  add(["oak_renewal_eligibility"], RENEWAL_MIGRATIONS[12], "oak_enrollment_owner", true, true, 0);
  add(["oak_renewal_checkout"], "20261121094200_module_1_repeat_renewal", "oak_enrollment_owner", true, true, 9);
  add(["oak_renewal_checkout_operation"], RENEWAL_MIGRATIONS[12], "oak_enrollment_owner", true, true, 1);
  add(["oak_guard_payment_receipt"], RENEWAL_MIGRATIONS[13], "postgres", false, false, 0);
  add(["oak_renewal_receipt_current"], RENEWAL_MIGRATIONS[13], "oak_enrollment_owner", false, false, 1);
  add(["oak_renewal_receipt_stage"], RENEWAL_MIGRATIONS[13], "oak_enrollment_owner", true, true, 4);
  add(["oak_renewal_receipt_view"], RENEWAL_MIGRATIONS[13], "oak_enrollment_owner", true, true, 2);
  add(["oak_renewal_payment_receipt","oak_renewal_payment_audit"], RENEWAL_MIGRATIONS[14], "oak_enrollment_owner", false, false, 1);
  add(["oak_renewal_submit"], RENEWAL_MIGRATIONS[14], "oak_enrollment_owner", true, true, 7);
  add(["oak_renewal_payment_operation"], RENEWAL_MIGRATIONS[14], "oak_enrollment_owner", true, true, 1);
  add(["oak_renewal_payments"], RENEWAL_MIGRATIONS[15], "oak_enrollment_owner", true, true, 2);
  add(["oak_renewal_credit_count","oak_renewal_redeem"], RENEWAL_MIGRATIONS[16], "oak_attendance_owner", true, false, 1);
  add(["oak_renewal_admin_payment","oak_renewal_decision_receipt"], RENEWAL_MIGRATIONS[16], "oak_enrollment_owner", false, false, 1);
  add(["oak_renewal_decision_preview","oak_renewal_decision_operation"], RENEWAL_MIGRATIONS[16], "oak_enrollment_owner", true, true, 1);
  add(["oak_renewal_decide"], RENEWAL_MIGRATIONS[16], "oak_enrollment_owner", true, true, 6);
  add(["oak_attendance_mark"], RENEWAL_MIGRATIONS[17], "oak_attendance_owner", true, true, 2);
  add(["oak_absence_decide"], RENEWAL_MIGRATIONS[17], "oak_attendance_owner", true, true, 7);
  add(["oak_absence_admin_detail","oak_attendance_student_request"], RENEWAL_MIGRATIONS[17], "oak_attendance_owner", true, true, 3);
  add(["oak_attendance_session"], RENEWAL_MIGRATIONS[17], "oak_attendance_owner", true, true, 1);
  add(["oak_guard_absence_projection"], RENEWAL_MIGRATIONS[19]);
  add(["oak_attendance_own_rows"], RENEWAL_MIGRATIONS[17], "oak_attendance_owner", false, false, 4);
  add(["oak_attendance_session_summary"], "20261121091100_module_schedule_reads", "oak_attendance_owner", false, false, 2);
  add(["oak_attendance_own_rows"], "20261121091100_module_schedule_reads", "oak_attendance_owner", false, false, 4);
  add(["oak_attendance_student_notifications"], "20261121091100_module_schedule_reads", "oak_attendance_owner", true, true, 2);
  for (const [name,args] of [["oak_schedule_draft",4],["oak_schedule_revise",6],["oak_schedule_publish",4],["oak_schedule_cancel",5]] as const) {
    add([name], "20261121090400_elite_scheduling_dispatch", "oak_scheduling_owner", true, true, args);
  }
  add(["oak_schedule_candidate"], "20261121090400_elite_scheduling_dispatch", "oak_scheduling_owner", false, false, 8);
  for (const [name,args] of [["oak_schedule_draft",4],["oak_schedule_revise",6],["oak_schedule_publish",4]] as const) {
    add([name], "20261121091000_scheduling_module_writes", "oak_scheduling_owner", true, true, args);
  }
  add(["oak_schedule_candidate"], "20261121091000_scheduling_module_writes", "oak_scheduling_owner", false, false, 8);
  add(["oak_schedule_snapshot"], "20261121091000_scheduling_module_writes", "oak_scheduling_owner", false, false, 3);
  add(["oak_student_profile_photo"], "20261121091300_profile_photo_operations", "oak_registration_owner", true, true, 0);
  add(["oak_profile_photo_operation"], "20261121091300_profile_photo_operations", "oak_registration_owner", true, true, 5);
  add(["oak_profile_photo_cleanup_candidates"], "20261121091400_profile_photo_cleanup", "oak_registration_owner", true, true, 0);
  add(["oak_finish_profile_photo_cleanup"], "20261121091400_profile_photo_cleanup", "oak_registration_owner", true, true, 2);
  add(["oak_payment_decide"], "20261121091500_initial_white_belt", "oak_enrollment_owner", true, true, 6);
  add(["oak_belt_record"], "20261121091500_initial_white_belt", "oak_enrollment_owner", true, true, 1);
  add(["oak_registration_schedule_trial"], "20261121091600_automatic_trial_foundation", "oak_registration_owner", true, true, 2);
  add(["oak_submission_email_snapshot"], "20261121091700_submission_email_snapshot", "oak_registration_owner", true, false, 1);
  add(["oak_registration_submission_email_v2"], "20261121091700_submission_email_snapshot", "oak_registration_owner", true, true, 1);
  add(["oak_admin_submission_email_claim_v2"], "20261121091700_submission_email_snapshot", "oak_registration_owner", true, true, 2);
  add(["oak_module_checklist_evidence"], "20261121091900_module_checklist_writes", "oak_attendance_owner", true, false, 2);
  add(["oak_module_checklist_record"], "20261121092400_module_checklist_progression", "oak_enrollment_owner", true, true, 9);
  add(["oak_module_checklist_own"], "20261121092000_module_checklist_own_reads", "oak_enrollment_owner", true, true, 3);
  add(["oak_module_checklist_operation"], "20261121092100_module_checklist_admin_api", "oak_enrollment_owner", true, true, 1);
  add(["oak_schedule_availability_pair"], "20261121092200_paired_resource_availability", "oak_scheduling_owner", true, true, 5);
  add(["oak_module_checklist_admin"], "20261121092300_module_checklist_admin_reads", "oak_enrollment_owner", true, true, 3);
  add(["oak_module_checklist_complete"], "20261121092400_module_checklist_progression", "oak_enrollment_owner", false, false, 1);
  add(["oak_module_checklist_choice_operation"], "20261121092500_module_checklist_choices", "oak_enrollment_owner", true, true, 1);
  add(["oak_module_checklist_choice_read"], "20261121093100_module_3_checklist_choices", "oak_enrollment_owner", true, true, 1);
  add(["oak_module_checklist_choice"], "20261121093100_module_3_checklist_choices", "oak_enrollment_owner", true, true, 5);
  add(["oak_module_checklist_appointment"], "20261121092600_module_3_checklist_binding", "oak_scheduling_owner", true, false, 3);
  add(["oak_module_3_checklist_record"], "20261121093900_module_3_repeat_applications", "oak_enrollment_owner", true, true, 10);
  add(["oak_module_3_checklist_sources"], "20261121092900_module_3_checklist_editor", "oak_scheduling_owner", true, false, 1);
  add(["oak_module_3_checklist_editor"], "20261121092900_module_3_checklist_editor", "oak_enrollment_owner", true, true, 1);
  add(["oak_module_3_legacy_decision"], "20261121093000_module_3_legacy_replay", "oak_enrollment_owner", true, true, 6);
  add(["oak_module_regular_transition_source"], "20261121093200_module_regular_transition_source", "oak_enrollment_owner", true, false, 1);
  add(["oak_module_regular_quote_bind"], "20261122090300_completed_module_training_formats", "oak_enrollment_owner", true, false, 1);
  add(["oak_guard_enrollment_records"], "20261122090300_completed_module_training_formats");
  add(["oak_check_module_regular_quote"], "20261122090300_completed_module_training_formats", "oak_enrollment_owner", true);
  add(["oak_module_regular_quote_current"], "20261121093700_module_regular_payment_checks", "oak_enrollment_owner", true, false, 1);
  add(["oak_renewal_receipt_current"], "20261121093700_module_regular_payment_checks", "oak_enrollment_owner", false, false, 1);
  add(["oak_renewal_decision_preview"], "20261121093700_module_regular_payment_checks", "oak_enrollment_owner", true, true, 1);
  add(["oak_renewal_decide"], "20261121093700_module_regular_payment_checks", "oak_enrollment_owner", true, true, 6);
  add(["oak_module_3_repeat_source"], "20261121094000_module_3_repeat_source_scope", "oak_enrollment_owner", true, false, 1);
  add(["oak_module_3_read"], "20261121093800_module_3_repeat_path", "oak_enrollment_owner", true, true, 1);
  add(["oak_module_3_write"], "20261121093800_module_3_repeat_path", "oak_enrollment_owner", true, false, 6);
  add(["oak_own_belt_evaluation_application"], "20261121094100_module_3_reviewed_application_status", "oak_enrollment_owner", true, true, 1);
  add(["oak_module_1_repeat_renewal"], "20261121094200_module_1_repeat_renewal", "oak_enrollment_owner", true, false, 1);
  add(["oak_guard_renewal_context"], "20261121094200_module_1_repeat_renewal");
  add(["oak_trial_slot_is_locked"], "20261121094300_locked_trial_next_week", "oak_registration_owner", true, true, 1);
  add(["oak_trial_slot_change"], "20261121094400_next_week_trial_conflicts", "oak_registration_owner", true, true, 9);
  add(["oak_schedule_availability_pair_edit"], "20261122090200_paired_availability_edits", "oak_scheduling_owner", true, true, 7);
  add(["oak_student_valid_id"], "20261122090000_student_valid_id_view", "oak_registration_owner", true, true, 0);
  add(["oak_guard_trial_slot_overlap"], "20261121094700_trial_overlap_body_consistency", "oak_registration_owner", true, false, 0);
  return rules;
}

function sourceHash(value: string): string { return createHash("sha256").update(value.replace(/\r\n/g, "\n")).digest("hex"); }
function reviewedBody(name: string, file: string): string {
  const match = migrationSql(file).replace(/\r\n/g, "\n").match(new RegExp(`CREATE(?: OR REPLACE)? FUNCTION public\\.${name}\\([\\s\\S]*?AS \\$fn\\$([\\s\\S]*?)\\$fn\\$;`));
  if (!match?.[1]) throw new Error("Reviewed renewal function source missing.");
  return match[1];
}

const privateTables = [...RENEWAL_TABLES.slice(0, 7), "synthetic_churn_scenarios", "synthetic_churn_events"];
const constraints = ["renewal_receipt_cleanup_time","module_progress_enrollment_source", "module_progress_identity_key", "module_progress_latest_revision",
  "module_revision_progress_source", "module_revision_paid_source", "module_revision_operation_source", "module_revision_version_key",
  "module_operation_source_key", "checkout_offer_purpose_source", "payment_checkout_purpose_source", "package_cycle_totals",
  "package_enrollment_cycle_key", "package_cycle_owner_key", "current_package_enrollment_source", "current_package_cycle_source",
  "renewal_context_checkout_source", "renewal_context_enrollment_source", "renewal_context_predecessor_source",
  "renewal_activation_payment_source", "renewal_activation_context_source", "renewal_activation_predecessor_source", "renewal_activation_successor_source",
  "medical_credit_state", "medical_revision_action", "medical_redemption_credit_source", "medical_redemption_package_source",
  "medical_redemption_revision_source", "medical_redemption_activation_source", "medical_redemption_credit_owner_key",
  "package_calendar_month", "package_usage_bounds"];
const triggers: Record<string, readonly [string, string, boolean]> = {
  payment_receipt_guard: ["payment_receipts", "oak_guard_payment_receipt", false],
  module_progress_guard: ["module_progress", "oak_guard_module_progress", false],
  module_revision_guard: ["module_progress_revisions", "oak_guard_module_revision", false],
  module_revision_immutable: ["module_progress_revisions", "oak_guard_module_history", false],
  module_operation_immutable: ["module_progress_operations", "oak_guard_module_history", false],
  module_sequence_guard: ["module_progress", "oak_check_module_sequence", true],
  module_operation_receipt_guard: ["module_progress_operations", "oak_check_module_operation", true],
  current_package_guard: ["enrollment_current_package", "oak_guard_current_package", false],
  trial_slot_overlap: ["trial_slots", "oak_guard_trial_slot_overlap", false],
  renewal_context_guard: ["renewal_checkout_context", "oak_guard_renewal_context", false],
  renewal_context_immutable: ["renewal_checkout_context", "oak_guard_renewal_history", false],
  renewal_activation_immutable: ["renewal_activations", "oak_guard_renewal_history", false],
  first_package_pointer: ["package_entitlements", "oak_initialize_first_package_pointer", false],
  renewal_checkout_context_required: ["enrollment_checkouts", "oak_check_renewal_consistency", true],
  renewal_payment_consistency: ["enrollment_payments", "oak_check_renewal_consistency", true],
  renewal_package_consistency: ["package_entitlements", "oak_check_renewal_consistency", true],
  renewal_pointer_consistency: ["enrollment_current_package", "oak_check_renewal_consistency", true],
  renewal_activation_consistency: ["renewal_activations", "oak_check_renewal_consistency", true],
  medical_redemption_revision_guard: ["medical_credit_revisions", "oak_guard_medical_redemption_revision", false],
  medical_redemption_immutable: ["medical_credit_redemptions", "oak_guard_attendance_history", false],
  medical_redemption_source_required: ["medical_carry_credits", "oak_check_medical_redemption", true],
  medical_redemption_revision_required: ["medical_credit_revisions", "oak_check_medical_redemption", true],
  medical_redemption_destination_required: ["medical_credit_redemptions", "oak_check_medical_redemption", true],
  medical_redemption_activation_count: ["renewal_activations", "oak_check_medical_redemption", true],
  medical_credit_guard: ["medical_carry_credits", "oak_guard_absence_projection", false],
};

/**
 * Verify the closed Feature007 foundation using metadata only, without participant/medical data reads.
 * @param client Trusted read-only checkpoint or guarded local fixture client/transaction.
 * @param runtimeRole Fixed restricted login to inspect, never a caller-selected role.
 * @param reportFailure Optional metadata-only diagnostic sink; receives no records, credentials or SQL bodies.
 * @returns Nothing when RLS, effective grants, private owners, exact reviewed function bodies and constraints match.
 * @throws Static safe error on drift/missing metadata. Does not create roles, repair history, change records or deploy.
 */
export async function checkRenewalFoundationSecurity(client: CatalogClient, runtimeRole: "oak_api" | "oak_api_test", reportFailure?: (detail: string) => void): Promise<void> {
  const reject = (detail: string) => {
    reportFailure?.(`Renewal metadata mismatch: ${detail}.`);
    return new Error("Renewal foundation security checkpoint failed.");
  };
  const tables = await client.$queryRaw<Array<{ name: string; safe: boolean }>>`SELECT c.relname AS name,
    c.relrowsecurity AND pg_get_userbyid(c.relowner)='postgres'
    AND NOT has_table_privilege(${runtimeRole}::name,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    AND NOT has_any_column_privilege(${runtimeRole}::name,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
    AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee=0)
    AND NOT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND
      (has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))) AS safe
    FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY(${[...privateTables]}::text[])`;
  if (tables.length !== privateTables.length || tables.some(row => !row.safe)) throw reject("private table permissions");
  const writers = await client.$queryRaw<Array<{ safe: boolean }>>`SELECT
    has_table_privilege((CASE WHEN c.relname='medical_credit_redemptions' THEN 'oak_attendance_owner' ELSE 'oak_enrollment_owner' END)::name,c.oid,'SELECT')
    AND has_table_privilege((CASE WHEN c.relname='medical_credit_redemptions' THEN 'oak_attendance_owner' ELSE 'oak_enrollment_owner' END)::name,c.oid,'INSERT')
    AND NOT has_table_privilege((CASE WHEN c.relname='medical_credit_redemptions' THEN 'oak_attendance_owner' ELSE 'oak_enrollment_owner' END)::name,c.oid,'DELETE,TRUNCATE,REFERENCES,TRIGGER')
    AND NOT EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
      AND has_column_privilege((CASE WHEN c.relname='medical_credit_redemptions' THEN 'oak_attendance_owner' ELSE 'oak_enrollment_owner' END)::name,c.oid,a.attnum,'UPDATE')
      AND NOT(a.attname=ANY(CASE c.relname WHEN 'module_progress' THEN ARRAY['state','version','completedAt','latestRevisionId','updatedAt']::text[]
        WHEN 'enrollment_current_package' THEN ARRAY['entitlementId','cycleNumber','version','updatedAt']::text[] ELSE ARRAY[]::text[] END))) AS safe
    FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY(${[...privateTables]}::text[])`;
  if (writers.length !== privateTables.length || writers.some(row => !row.safe)) throw reject("private writer permissions");
  const medicalScope = await client.$queryRaw<Array<{ safe: boolean }>>`SELECT
    NOT EXISTS(SELECT 1 FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname IN
      ('absence_operations','absence_evidence','absence_requests','absence_decisions','medical_carry_credits','medical_credit_revisions','medical_credit_redemptions')
      AND (has_table_privilege('oak_enrollment_owner',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') OR has_any_column_privilege('oak_enrollment_owner',c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
    AND NOT has_table_privilege('oak_attendance_owner','public.renewal_activations','INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    AND NOT has_any_column_privilege('oak_attendance_owner','public.renewal_activations','INSERT,UPDATE,REFERENCES')
    AND NOT EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid='public.renewal_activations'::regclass AND a.attnum>0 AND NOT a.attisdropped
      AND has_column_privilege('oak_attendance_owner',a.attrelid,a.attnum,'SELECT')
      AND a.attname<>ALL(ARRAY['id','enrollmentId','userId','successorId','cycleNumber','operationId','actorId','redemptionBatchId','confirmedAt','redeemedSessions']::text[])) AS safe`;
  if (medicalScope.length !== 1 || !medicalScope[0]?.safe) throw reject("medical scope");
  const owners = await client.$queryRaw<Array<{ safe: boolean }>>`SELECT NOT(rolcanlogin OR rolinherit OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    AND NOT pg_has_role(${runtimeRole}::name,r.oid,'MEMBER') AND NOT pg_has_role('oak_runtime',r.oid,'MEMBER')
    AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid) AND NOT has_schema_privilege(r.oid,'public','CREATE') AS safe
    FROM pg_roles r WHERE rolname IN('oak_enrollment_owner','oak_attendance_owner')`;
  if (owners.length !== 2 || owners.some(row => !row.safe)) throw reject("owner roles");
  const bookingScope = await client.$queryRaw<Array<{ safe: boolean }>>`SELECT
    has_function_privilege('oak_scheduling_owner','public.oak_schedule_paid_source(uuid)','EXECUTE')
    AND NOT has_any_column_privilege('oak_scheduling_owner','public.enrollment_current_package','SELECT,INSERT,UPDATE,REFERENCES')
    AND NOT has_any_column_privilege('oak_scheduling_owner','public.renewal_activations','SELECT,INSERT,UPDATE,REFERENCES') AS safe`;
  if (bookingScope.length !== 1 || !bookingScope[0]?.safe) throw reject("booking scope");
  const previewBoundary = await client.$queryRaw<Array<{ safe: boolean }>>`SELECT
    has_function_privilege('oak_enrollment_owner','public.oak_renewal_preview_counts()','EXECUTE')
    AND has_function_privilege('oak_enrollment_owner','public.oak_renewal_credit_count(uuid)','EXECUTE')
    AND has_function_privilege('oak_enrollment_owner','public.oak_renewal_redeem(uuid)','EXECUTE')
    AND NOT has_any_column_privilege('oak_enrollment_owner','public.medical_carry_credits','SELECT,INSERT,UPDATE,REFERENCES')
    AND NOT has_any_column_privilege('oak_enrollment_owner','public.absence_requests','SELECT,INSERT,UPDATE,REFERENCES') AS safe`;
  if (previewBoundary.length !== 1 || !previewBoundary[0]?.safe) throw reject("preview boundary");
  const pickerNameGrant = await client.$queryRaw<Array<{ safe: boolean }>>`SELECT
    has_column_privilege('oak_enrollment_owner','public.users','displayName','SELECT') AS safe`;
  if (pickerNameGrant.length !== 1 || !pickerNameGrant[0]?.safe) throw reject("picker name grant");
  const profileScope = await client.$queryRaw<Array<{ safe: boolean }>>`SELECT
    NOT EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid='public.student_profiles'::regclass AND a.attnum>0 AND NOT a.attisdropped
      AND has_column_privilege('oak_enrollment_owner',a.attrelid,a.attnum,'SELECT') AND a.attname<>ALL(ARRAY['applicationId','firstName','surname','dateOfBirth']::text[]))
    AND has_column_privilege('oak_enrollment_owner','public.student_profiles','applicationId','SELECT')
    AND has_column_privilege('oak_enrollment_owner','public.student_profiles','firstName','SELECT')
    AND has_column_privilege('oak_enrollment_owner','public.student_profiles','surname','SELECT')
    AND has_column_privilege('oak_enrollment_owner','public.student_profiles','dateOfBirth','SELECT')
    AND EXISTS(SELECT 1 FROM pg_policy p WHERE p.polrelid='public.student_profiles'::regclass AND p.polname='module_admin_profile_names'
      AND p.polcmd='r' AND p.polroles=ARRAY['oak_enrollment_owner'::regrole::oid] AND p.polpermissive
      AND regexp_replace(pg_get_expr(p.polqual,p.polrelid),'[[:space:]()]|public[.]','','g') =
      'EXISTSSELECT1FROMusersWHEREusers.id=oak_current_user_idANDusers.role=''ADMIN''::"Role"') AS safe`;
  if (profileScope.length !== 1 || !profileScope[0]?.safe) throw reject("profile scope");
  const rules = functions();
  const fns = await client.$queryRaw<Array<{ name: string; owner: string; definer: boolean; args: number; fixed: boolean; runtime: boolean; exposed: boolean; body: string }>>`SELECT p.proname AS name,pg_get_userbyid(p.proowner) AS owner,p.prosecdef AS definer,p.pronargs::integer AS args,
    EXISTS (SELECT 1 FROM unnest(p.proconfig) AS setting WHERE setting IN ('search_path=pg_catalog, pg_temp','search_path=pg_catalog,pg_temp')) AS fixed,has_function_privilege(${runtimeRole}::name,p.oid,'EXECUTE') AS runtime,
    (EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') OR
     EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND has_function_privilege(r.oid,p.oid,'EXECUTE'))) AS exposed,p.prosrc AS body
    FROM pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.proname=ANY(${Object.keys(rules)}::text[])`;
  if (fns.length !== Object.keys(rules).length || new Set(fns.map(row => row.name)).size !== fns.length) throw reject("function inventory");
  for (const row of fns) {
    const expected = rules[row.name];
    if (!expected || row.owner !== expected.owner || row.definer !== expected.definer || row.args !== expected.args || !row.fixed || row.runtime !== expected.runtime || row.exposed || sourceHash(row.body) !== sourceHash(reviewedBody(row.name, expected.file))) throw reject(`${row.name}: ${[row.owner !== expected?.owner && "owner", row.definer !== expected?.definer && "security mode", row.args !== expected?.args && "arguments", !row.fixed && "search path", row.runtime !== expected?.runtime && "runtime permission", row.exposed && "public/platform permission", expected && sourceHash(row.body) !== sourceHash(reviewedBody(row.name, expected.file)) && "body"].filter(Boolean).join(", ")}`);
  }
  const found = await client.$queryRaw<Array<{ name: string; valid: boolean; deferred: boolean; initially: boolean }>>`SELECT conname AS name,convalidated AS valid,condeferrable AS deferred,condeferred AS initially FROM pg_constraint
    WHERE connamespace='public'::regnamespace AND conname=ANY(${constraints}::text[])`;
  if (found.length !== constraints.length || found.some(row => !row.valid || row.deferred !== (row.name === 'module_progress_latest_revision') || row.initially !== row.deferred)) throw reject("constraints");
  const bindings = await client.$queryRaw<Array<{ name: string; table: string; fn: string; deferred: boolean; initially: boolean; enabled: string }>>`SELECT t.tgname AS name,c.relname AS table,p.proname AS fn,t.tgdeferrable AS deferred,t.tginitdeferred AS initially,t.tgenabled::text AS enabled
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_proc p ON p.oid=t.tgfoid WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal AND t.tgname=ANY(${Object.keys(triggers)}::text[])`;
  if (bindings.length !== Object.keys(triggers).length) throw reject("trigger inventory");
  for (const row of bindings) {
    const expected = triggers[row.name];
    if (!expected || row.table !== expected[0] || row.fn !== expected[1] || row.deferred !== expected[2] || row.initially !== row.deferred || row.enabled !== 'O') throw reject("trigger bindings");
  }
  const indexes = await client.$queryRaw<Array<{ name: string; valid: boolean; unique: boolean; definition: string }>>`SELECT c.relname AS name,i.indisvalid AS valid,i.indisunique AS unique,pg_get_indexdef(i.indexrelid) AS definition
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relnamespace='public'::regnamespace AND c.relname IN('payment_one_pending_per_student','enrollment_payments_canonicalReference_key','package_one_first_per_enrollment')`;
  if (indexes.length !== 3 || indexes.some(row => !row.valid || !row.unique || row.definition.includes('purpose') ||
    (row.name === 'payment_one_pending_per_student' && (!row.definition.includes('"userId"') || !row.definition.includes('PENDING'))) ||
    (row.name === 'enrollment_payments_canonicalReference_key' && !row.definition.includes('"canonicalReference"')) ||
    (row.name === 'package_one_first_per_enrollment' && !row.definition.includes('FIRST')))) throw reject("indexes");
}

/**
 * Permit own quotes/receipts and structurally valid Pending claims while refusing decisions/activation and medical spending.
 * @param client Owner-controlled development admin client, after complete migration/security validation.
 * @returns Nothing for consistent assessed history/first pointers, Ready-backed Pending claims and no renewal spending.
 * @throws Static safe error on source drift or premature renewal data. Read-only, returns no private records.
 */
export async function checkClosedRenewalDeployment(client: CatalogClient): Promise<void> {
  const rows = await client.$queryRaw<Array<{ safe: boolean }>>`SELECT
    NOT EXISTS(SELECT 1 FROM public.enrollment_payments p WHERE p.purpose='RENEWAL' AND
      (p.status<>'PENDING' OR NOT EXISTS(SELECT 1 FROM public.renewal_checkout_context q
        JOIN public.enrollment_current_package ptr ON ptr."enrollmentId"=q."enrollmentId" AND ptr."userId"=q."userId"
        WHERE q."checkoutId"=p."checkoutId" AND q."userId"=p."userId" AND q."predecessorId"=ptr."entitlementId" AND q."currentPackageVersion"=ptr.version)
       OR NOT EXISTS(SELECT 1 FROM public.payment_receipts r WHERE r."paymentId"=p.id AND r."checkoutId"=p."checkoutId"
        AND r."userId"=p."userId" AND r.state='READY' AND NOT r."cleanupPending" AND r."amountDueCentavos"=p."amountSentCentavos")))
    AND NOT EXISTS(SELECT 1 FROM public.renewal_activations)
    AND NOT EXISTS(SELECT 1 FROM public.package_entitlements WHERE kind='RENEWAL')
    AND NOT EXISTS(SELECT 1 FROM public.module_progress m WHERE m.version>1 AND NOT EXISTS(
      SELECT 1 FROM public.module_progress_revisions r WHERE r.id=m."latestRevisionId" AND r."progressId"=m.id AND r."userId"=m."userId"
       AND r.version=m.version AND r."newState"=m.state AND r."createdAt"=m."updatedAt"))
    AND NOT EXISTS(SELECT 1 FROM public.medical_credit_redemptions)
    AND NOT EXISTS(SELECT 1 FROM public.medical_carry_credits WHERE state='REDEEMED')
    AND NOT EXISTS(SELECT 1 FROM public.student_enrollments e LEFT JOIN public.enrollment_current_package c ON c."enrollmentId"=e.id AND c."userId"=e."userId"
      LEFT JOIN public.package_entitlements p ON p.id=c."entitlementId" AND p."enrollmentId"=e.id AND p."userId"=e."userId"
      WHERE c."enrollmentId" IS NULL OR p.id IS NULL OR c."cycleNumber"<>0 OR c.version<>1 OR p.kind<>'FIRST' OR p."cycleNumber"<>0 OR c."updatedAt" IS DISTINCT FROM p."startsAt") AS safe`;
  if (rows.length !== 1 || !rows[0]?.safe) throw new Error("Closed renewal rollout requires owner review.");
}

/** Verify persisted renewal outcomes and package links after Admin decisions are enabled. */
export async function checkActiveRenewalDeployment(client: CatalogClient): Promise<void> {
  const rows = await client.$queryRaw<Array<{ safe: boolean }>>`SELECT
    NOT EXISTS (
      SELECT 1 FROM public.enrollment_payments p
      LEFT JOIN public.renewal_checkout_context q ON q."checkoutId"=p."checkoutId" AND q."userId"=p."userId"
      LEFT JOIN public.renewal_activations a ON a."paymentId"=p.id
      LEFT JOIN public.payment_outcomes o ON o."paymentId"=p.id
      WHERE p.purpose='RENEWAL' AND (
        q."checkoutId" IS NULL OR
        NOT EXISTS (SELECT 1 FROM public.payment_receipts r WHERE r."paymentId"=p.id AND r."checkoutId"=p."checkoutId"
          AND r."userId"=p."userId" AND r.state='READY' AND NOT r."cleanupPending" AND r."amountDueCentavos"=p."amountSentCentavos") OR
        (p.status='CONFIRMED') IS DISTINCT FROM (a.id IS NOT NULL) OR
        (p.status='PENDING' AND o.id IS NOT NULL) OR
        (p.status<>'PENDING' AND (o.status IS DISTINCT FROM p.status OR o."userId" IS DISTINCT FROM p."userId"))
      )
    ) AND NOT EXISTS (
      SELECT 1 FROM public.student_enrollments e
      LEFT JOIN public.enrollment_current_package c ON c."enrollmentId"=e.id AND c."userId"=e."userId"
      LEFT JOIN public.package_entitlements g ON g.id=c."entitlementId"
      WHERE g.id IS NULL OR c."updatedAt" IS DISTINCT FROM g."startsAt" OR EXISTS (
        SELECT 1 FROM public.package_entitlements newer WHERE newer."enrollmentId"=e.id AND newer."cycleNumber">c."cycleNumber")
    ) AND NOT EXISTS (
      SELECT 1 FROM public.renewal_activations a
      JOIN public.package_entitlements g ON g.id=a."successorId"
      JOIN public.enrollment_payments p ON p.id=a."paymentId"
      WHERE p.status<>'CONFIRMED' OR g."redeemedSessions"<>a."redeemedSessions" OR
        a."redeemedSessions"<>(SELECT count(*) FROM public.medical_credit_redemptions d WHERE d."activationId"=a.id)
    ) AND NOT EXISTS (
      SELECT 1 FROM public.medical_carry_credits c
      WHERE (c.state='REDEEMED') IS DISTINCT FROM
        EXISTS (SELECT 1 FROM public.medical_credit_redemptions d WHERE d."creditId"=c.id)
    ) AS safe`;
  if (rows.length !== 1 || !rows[0]?.safe) throw new Error("Active renewal data requires owner review.");
}
