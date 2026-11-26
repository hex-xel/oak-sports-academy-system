import { checkModule3SchedulingSecurity } from "./helpers/module-3-scheduling-security.js";
import { checkEliteFoundationSecurity } from "./helpers/elite-security.js";
import { checkProfilePhotoReplacementSecurity } from "./helpers/profile-photo-security.js";
import { checkInitialBeltSecurity } from "./helpers/initial-belt-security.js";
import { REVIEWED_MIGRATIONS } from "./helpers/migration-manifest.js";
import { RENEWAL_MIGRATIONS, checkRenewalMigrationHistory, checkRenewalFoundationSecurity, checkActiveRenewalDeployment } from "./helpers/renewal-security.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { matchesMigrationLineEndings } from "./helpers/migration-checksum.js";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";
import { registrationDevelopmentUrl } from "./helpers/registration-development-target.js";
import { STUDENT_ENROLLMENT_MIGRATION, validateEnrollmentHistory, type MigrationHistoryRow } from "./helpers/enrollment-migration-history.js";
import { prepareEnrollmentMigrationRole } from "./helpers/enrollment-migration-role.js";
import { prepareSchedulingMigrationRole } from "./helpers/scheduling-migration-role.js";
import { checkSchedulingFoundationSecurity } from "./helpers/scheduling-security.js";
import { checkPaymentReceiptSecurity } from "./helpers/payment-receipt-security.js";
import { checkAttendanceFoundationSecurity } from "./helpers/attendance-security.js";
import { prepareAttendanceMigrationRole } from "./helpers/attendance-migration-role.js";

const expected: readonly string[] = REVIEWED_MIGRATIONS;
const passwordRecoveryMigration = "20261118090200_student_password_recovery";
const module3FoundationMigration = "20261120090300_module_3_schedule_foundation";
const failedRecoveryChecksums = new Set([
  "7fbac9e208954734f4ab69e3020594e8f9c374f213cd98b068a27a8daa370404",
  "39a4b9747679c91de9df654439878a78be0033e91303b67c734f175dfda3e763",
]);

// Owner-invoked checkpoint only; default mode is read-only. Never import from the API.
const envFile = fileURLToPath(new URL("../.env", import.meta.url));
const migrations = fileURLToPath(new URL("../prisma/migrations/", import.meta.url));

let admin: PrismaClient | undefined;
let runtime: PrismaClient | undefined;
let stage = "command arguments (--apply, --recover-student-enrollment, or --recover-password-recovery)";
try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && !["--apply", "--recover-student-enrollment", "--recover-password-recovery", "--recover-module-3-foundation", "--recover-trial-slot-overlap"].includes(args[0]!))) throw new Error();
  stage = "private .env loading";
  if (existsSync(envFile)) loadEnvFile(envFile);
  stage = "NODE_ENV (must be explicitly development)";
  if (process.env.NODE_ENV !== "development") throw new Error();
  stage = "DIRECT_URL (confirmed project, postgres login, port 5432 and sslmode=require)";
  const direct = registrationDevelopmentUrl(process.env.DIRECT_URL, "postgres");
  stage = "DATABASE_URL (confirmed project, oak_api login, port 5432 and sslmode=require)";
  const restricted = registrationDevelopmentUrl(process.env.DATABASE_URL, "oak_api");
  stage = "local migration directory allowlist";
  const local = readdirSync(migrations, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  if (JSON.stringify(local) !== JSON.stringify(expected)) throw new Error();
  const studentChecksum = createHash("sha256").update(readFileSync(new URL(
    "../prisma/migrations/20261109090200_student_enrollment/migration.sql", import.meta.url))).digest("hex");
  stage = "Prisma client construction";
  admin = new PrismaClient({ datasources: { db: { url: direct } }, log: [], errorFormat: "minimal" });
  runtime = new PrismaClient({ datasources: { db: { url: restricted } }, log: [], errorFormat: "minimal" });
  stage = "database identity";
  const identity = await admin.$queryRaw<Array<{ db: string; role: string }>>`SELECT current_database() AS db, current_user AS role`;
  if (identity[0]?.db !== "postgres" || identity[0]?.role !== "postgres") throw new Error();
  const roles = await runtime.$queryRaw<Array<{ db: string; role: string; unsafe: boolean; members: string[]; owned: bigint; visible: bigint }>>`
    SELECT current_database() AS db, current_user AS role,
      (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication) AS unsafe,
      ARRAY(SELECT r.rolname::text FROM pg_roles r WHERE r.rolname <> current_user AND pg_has_role(current_user,r.oid,'MEMBER')) AS members,
      (SELECT count(*) FROM pg_class WHERE relowner=(SELECT oid FROM pg_roles WHERE rolname=current_user) AND relkind IN ('r','p')) AS owned,
      (SELECT count(*) FROM public.users) AS visible FROM pg_roles WHERE rolname=current_user`;
  const role = roles[0];
  if (!role || role.db !== "postgres" || role.role !== "oak_api" || role.unsafe || role.owned !== 0n || role.visible !== 0n ||
    role.members.length !== 1 || role.members[0] !== "oak_runtime") throw new Error();
  stage = "migration history";
  const history = async (recovery = false, recoverPassword = false, recoverModule3 = false, recoverTrialOverlap = false) => {
    const rows = await admin!.$queryRaw<MigrationHistoryRow[]>`
      SELECT migration_name,checksum,finished_at,rolled_back_at,applied_steps_count
      FROM public._prisma_migrations ORDER BY migration_name`;
    const recoverySql = readFileSync(new URL(`../prisma/migrations/${passwordRecoveryMigration}/migration.sql`, import.meta.url));
    const reviewedFailures = rows.filter(row => row.migration_name === passwordRecoveryMigration &&
      !row.finished_at && row.applied_steps_count === 0 &&
      (failedRecoveryChecksums.has(row.checksum) || matchesMigrationLineEndings(recoverySql, row.checksum)));
    const unresolved = reviewedFailures.filter(row => !row.rolled_back_at);
    if (recoverPassword && unresolved.length !== 1) throw new Error();
    const module3Sql=readFileSync(new URL(`../prisma/migrations/${module3FoundationMigration}/migration.sql`,import.meta.url));
    const module3Failures=rows.filter(row=>row.migration_name===module3FoundationMigration && !row.finished_at && row.applied_steps_count===0
      && matchesMigrationLineEndings(module3Sql,row.checksum));
    if(recoverModule3 && module3Failures.filter(row=>!row.rolled_back_at).length!==1) throw new Error();
    const trialOverlapName="20261121094600_trial_slot_overlap_guard";
    const trialOverlapSql=readFileSync(new URL(`../prisma/migrations/${trialOverlapName}/migration.sql`,import.meta.url));
    const trialOverlapFailures=rows.filter(row=>row.migration_name===trialOverlapName && !row.finished_at && row.applied_steps_count===0
      && (new Set(["f2062ad188a7dfc310ec4cf5246b36e171fab5dc062f6bb5c131e8d48f1ea08d", "8d11f96df12695a6ae8eb1ac07304a455a3e392402cc21d4002c361bd8a4a27f"]).has(row.checksum) || matchesMigrationLineEndings(trialOverlapSql,row.checksum)));
    if(recoverTrialOverlap && trialOverlapFailures.filter(row=>!row.rolled_back_at).length!==1) throw new Error();
    const historyRows = rows.filter(row => (!reviewedFailures.includes(row) || (!row.rolled_back_at && !recoverPassword))
      && (!module3Failures.includes(row) || (!row.rolled_back_at && !recoverModule3))
      && (!trialOverlapFailures.includes(row) || (!row.rolled_back_at && !recoverTrialOverlap)));
    let result: ReturnType<typeof validateEnrollmentHistory>;
    try {
      result = validateEnrollmentHistory(historyRows, expected, studentChecksum, recovery);
    } catch (error) {
      const known = new Set<string>(expected);
      const completed = rows.filter(row => row.finished_at && !row.rolled_back_at);
      const names = completed.map(row => row.migration_name).sort();
      const mismatch = expected.slice(0, names.length).find((name, index) => name !== names[index]);
      const unfinished = rows.filter(row => !row.finished_at && !row.rolled_back_at);
      const rolledBack = rows.filter(row => row.rolled_back_at);
      const labels = (entries: MigrationHistoryRow[]) =>
        entries.map(row => known.has(row.migration_name) ? row.migration_name : "(unknown migration)").join(", ") || "none";
      console.error(`Migration history diagnostic: ${completed.length} completed; ${rows.filter(row => !known.has(row.migration_name)).length} unknown entries; first expected prefix mismatch: ${mismatch ?? "none"}.`);
      console.error(`Unfinished: ${labels(unfinished)}. Rolled back: ${labels(rolledBack)}.`);
      if (unfinished.some(row => row.migration_name === "20261118090200_student_password_recovery")) {
        const [failure] = await admin!.$queryRaw<Array<{
          sqlstate: string | null; setRole: boolean; schemaPermission: boolean;
          tableExists: boolean; functionsExist: boolean;
        }>>`
          SELECT substring(logs from 'ERROR:  ([0-9A-Z]{5}):') AS sqlstate,
            coalesce(logs ILIKE '%must be able to SET ROLE%', false) AS "setRole",
            coalesce(logs ILIKE '%permission denied for schema public%', false) AS "schemaPermission",
            to_regclass('public.student_password_recovery') IS NOT NULL AS "tableExists",
            EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public' AND p.proname IN
              ('oak_student_recovery_issue', 'oak_student_recovery_verify', 'oak_student_recovery_finish')) AS "functionsExist"
          FROM public._prisma_migrations
          WHERE migration_name = '20261118090200_student_password_recovery'
            AND finished_at IS NULL AND rolled_back_at IS NULL
          ORDER BY started_at DESC LIMIT 1`;
        if (failure) {
          const category = failure.setRole ? "owner SET ROLE permission"
            : failure.schemaPermission ? "public schema permission" : "unclassified";
          const state = failure.sqlstate && /^[0-9A-Z]{5}$/.test(failure.sqlstate) ? failure.sqlstate : "unavailable";
          console.error(`Password recovery migration: ${category}; SQLSTATE ${state}; table present: ${failure.tableExists}; recovery functions present: ${failure.functionsExist}.`);
        }
      }
      throw error;
    }
    try {
      checkRenewalMigrationHistory(rows);
    } catch (error) {
      if (error instanceof Error && RENEWAL_MIGRATIONS.some(name => error.message === `Renewal migration history requires owner review for ${name}.`)) {
        console.error(error.message);
      }
      throw error;
    }
    return result;
  };
  const runPrisma = (command: "deploy" | "resolve", migration = STUDENT_ENROLLMENT_MIGRATION) => {
    const require = createRequire(import.meta.url);
    const child = spawnSync(process.execPath, [require.resolve("prisma/build/index.js"), "migrate", command,
      ...(command === "resolve" ? ["--rolled-back", migration] : []), "--schema",
      fileURLToPath(new URL("../prisma/schema.prisma", import.meta.url))], {
      env: { ...process.env, DATABASE_URL: direct, DIRECT_URL: direct }, encoding: "utf8", stdio: "pipe",
      timeout: 120_000, windowsHide: true, maxBuffer: 1024 * 1024,
    });
    if (child.error || child.status !== 0) {
      // Allowlisted codes are useful without forwarding SQL/connection diagnostics.
      const output = `${child.stdout ?? ""}\n${child.stderr ?? ""}`;
      const codes = [...new Set(output.match(/\b(?:P\d{4}|42501|25P02|55P03|57014)\b/g) ?? [])].slice(0, 4);
      const category = /permission denied for function/i.test(output) ? "function-owner grant permission"
        : /must be able to SET ROLE/i.test(output) ? "function-owner SET permission"
        : /permission denied to grant role/i.test(output) ? "migration role grant permission" : null;
      const timeout = child.error && "code" in child.error && child.error.code === "ETIMEDOUT";
      const details = [typeof child.status === "number" ? `exit=${child.status}` : null,
        ...codes, category, timeout ? "child timeout" : null].filter(Boolean);
      console.error(`Prisma ${command} failed${details.length ? ` (${details.join(", ")})` : ""}.`);
      throw new Error();
    }
  };
  if(args[0]==="--recover-trial-slot-overlap"){
    stage="reviewed trial overlap failed-attempt history";
    const reviewed=await history(false,false,false,true);
    const migration="20261121094600_trial_slot_overlap_guard";
    if(expected[reviewed.completed]!==migration) throw new Error();
    stage="trial overlap transaction rollback evidence";
    const [evidence]=await admin.$queryRaw<Array<{clean:boolean}>>`SELECT
      NOT EXISTS(SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname='oak_guard_trial_slot_overlap')
      AND NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='public.trial_slots'::regclass AND tgname='trial_slot_overlap')
      AND NOT has_schema_privilege('oak_registration_owner','public','CREATE')
      AND NOT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
        AND backend_type='client backend' AND state<>'idle') AS clean`;
    if(evidence?.clean!==true) throw new Error();
    stage="reviewed trial overlap rollback resolution";
    runPrisma("resolve",migration);
    if((await history()).completed!==reviewed.completed) throw new Error();
    console.log("Reviewed trial overlap attempt marked rolled back. No migrations applied. Next run --apply.");
  } else if(args[0]==="--recover-module-3-foundation"){
    stage="reviewed Module 3 foundation failed-attempt history";
    const reviewed=await history(false,false,true);
    if(expected[reviewed.completed]!==module3FoundationMigration) throw new Error();
    stage="Module 3 foundation transaction rollback evidence";
    const [evidence]=await admin.$queryRaw<Array<{clean:boolean}>>`SELECT
      to_regclass('public.module_3_sessions') IS NULL AND to_regclass('public.module_3_session_members') IS NULL
      AND to_regclass('public.module_3_schedule_operations') IS NULL
      AND NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='public.belt_evaluation_applications'::regclass AND conname='belt_application_schedule_identity')
      AND NOT EXISTS(SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace
        AND proname IN('oak_module_3_schedule_roster_guard','oak_module_3_schedule_candidates'))
      AND NOT has_schema_privilege('oak_scheduling_owner','public','CREATE')
      AND NOT has_schema_privilege('oak_enrollment_owner','public','CREATE')
      AND NOT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
        AND backend_type='client backend' AND state<>'idle') AS clean`;
    if(evidence?.clean!==true) throw new Error();
    stage="explicit reviewed Module 3 rollback resolution (metadata only)";
    runPrisma("resolve",module3FoundationMigration);
    if((await history()).completed!==reviewed.completed) throw new Error();
    console.log("Reviewed Module 3 foundation attempt marked rolled back. No migrations applied. Next run --apply.");
  } else if (args[0] === "--recover-password-recovery") {
    stage = "reviewed password recovery failed-attempt history";
    const reviewed = await history(false, true);
    if (expected[reviewed.completed] !== passwordRecoveryMigration) throw new Error();
    stage = "password recovery transaction rollback evidence";
    const [evidence] = await admin.$queryRaw<Array<{ clean: boolean }>>`
      SELECT to_regclass('public.student_password_recovery') IS NULL
        AND NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proname IN
          ('oak_student_recovery_issue', 'oak_student_recovery_verify', 'oak_student_recovery_finish'))
        AND NOT has_column_privilege('oak_auth_owner', 'public.users', 'passwordHash', 'UPDATE')
        AND NOT has_schema_privilege('oak_auth_owner', 'public', 'CREATE') AS clean`;
    if (!evidence?.clean) throw new Error();
    stage = "explicit reviewed password recovery resolution (metadata only)";
    runPrisma("resolve", passwordRecoveryMigration);
    const recovered = await history();
    if (recovered.completed !== reviewed.completed) throw new Error();
    console.log("Reviewed password recovery attempt marked rolled back. No migrations applied. Next run --apply.");
  } else if (args[0] === "--recover-student-enrollment") {
    stage = "reviewed Student enrollment failed-attempt history";
    const reviewed = await history(true);
    if (!reviewed.failedStudent || reviewed.completed !== expected.length - 1) throw new Error();
    stage = "Student enrollment transaction rollback evidence";
    const evidence = await admin.$queryRaw<Array<{ clean: boolean }>>`SELECT
      NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
        AND p.proname IN('oak_enrollment_student','oak_enrollment_audit','oak_enrollment_offers','oak_enrollment_checkout','oak_enrollment_submit'))
      AND NOT EXISTS(SELECT 1 FROM pg_policies WHERE schemaname='public'
        AND policyname IN('enrollment_audit_insert','enrollment_application_lock'))
      AND NOT has_table_privilege('oak_enrollment_owner','public.audit_logs','INSERT')
      AND NOT has_column_privilege('oak_enrollment_owner','public.registration_applications','id','UPDATE')
      AND NOT has_function_privilege('oak_enrollment_owner','public.oak_audit_head()','EXECUTE')
      AND NOT has_schema_privilege('oak_enrollment_owner','public','CREATE')
      AND NOT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
        AND state<>'idle' AND query LIKE '%oak_enrollment_%') AS clean`;
    if (evidence.length !== 1 || evidence[0]?.clean !== true) throw new Error();
    stage = "explicit reviewed failed-attempt resolution (metadata only)";
    runPrisma("resolve");
    const recovered = await history();
    if (recovered.completed !== expected.length - 1) throw new Error();
    console.log("Reviewed Student enrollment attempt marked rolled back. No schema or data reset; no migrations applied. Next run --apply.");
  } else {
    let count = (await history()).completed;
    console.log(`Development target and restricted runtime passed. Pending migrations: ${expected.length - count}.`);
    if(count<expected.length){
      console.log("Pending reviewed migrations (names only):");
      for(const name of expected.slice(count)) console.log(`- ${name}`);
      const missingModule3=expected.slice(count).filter(name=>name.includes("_module_3_"));
      console.log(missingModule3.length
        ? "Evaluation calendar/history deployment is incomplete: pending Module 3 migrations listed above."
        : "No Module 3 migration is pending; pending counts alone do not explain evaluation errors.");
    }
    if (args[0] === "--apply" && count < expected.length) {
      // Feature 004 accepts only a Home-complete target or its validated enrollment
      // foundation prefix. Older registration/Home deployment remains a separate review.
      stage = "enrollment prerequisite migration history (Student Home must already be deployed)";
      if (count < expected.indexOf("20261109090100_enrollment_foundation")) throw new Error();
      stage = "migration-login enrollment owner SET ROLE preparation";
      await prepareEnrollmentMigrationRole(admin);
      if (expected.slice(count).some(name => name.includes("_scheduling_") || name === "20261113090200_attendance_accounting" || name === RENEWAL_MIGRATIONS[5])) {
        stage = "migration-login scheduling owner SET ROLE preparation";
        await prepareSchedulingMigrationRole(admin);
      }
      if (expected.slice(count).some(name => name === "20261113090200_attendance_accounting" || name === "20261113090300_attendance_admin_reads" || name === "20261113090400_attendance_at_session_start" || name === "20261113090500_attendance_student_reads" || name === "20261114090000_absence_evidence_workflow" || name === "20261114090100_absence_explanation_submission" || name === "20261114090200_absence_admin_review" || name === "20261114090300_attendance_own_outcomes" || name === RENEWAL_MIGRATIONS[2] || name === RENEWAL_MIGRATIONS[4] || name === RENEWAL_MIGRATIONS[5] || name === RENEWAL_MIGRATIONS[12] || name === RENEWAL_MIGRATIONS[16] || name === RENEWAL_MIGRATIONS[17])) {
        stage = "migration-login attendance owner SET ROLE preparation";
        await prepareAttendanceMigrationRole(admin);
      }
      stage = "migration deployment (some migrations may have applied; inspect history before retrying)";
      runPrisma("deploy");
      count = (await history()).completed;
    }
    if (count === expected.length) {
      stage = "registration table security";
      const tables = ["registration_applications", "registration_capabilities", "email_verification_challenges", "student_profiles",
        "consent_evidence", "registration_documents", "trial_assessments", "email_deliveries", "registration_decoy_flows"];
      const rows = await admin.$queryRaw<Array<{ name: string; rls: boolean; owner: string; writes: boolean; reads: boolean; exposed: boolean }>>`
        SELECT c.relname AS name,c.relrowsecurity AS rls,pg_get_userbyid(c.relowner) AS owner,
          has_table_privilege('oak_api',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS writes,
          has_table_privilege('oak_api',c.oid,'SELECT') AS reads,
          EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) acl
            LEFT JOIN pg_roles grantee ON grantee.oid=acl.grantee
            WHERE acl.grantee=0 OR grantee.rolname IN ('anon','authenticated','service_role')) AS exposed
          FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='public' AND c.relname=ANY(${tables}::text[])`;
      if (rows.length !== tables.length || rows.some(row => !row.rls || row.owner !== "postgres" || row.writes || row.exposed ||
        (["registration_capabilities", "email_verification_challenges", "registration_decoy_flows"].includes(row.name) && row.reads))) throw new Error();
      const visible = await runtime.registrationApplication.count();
      if (visible !== 0) throw new Error();
      stage = "enrollment table security";
      const enrollmentTables = ["payment_receipts", "training_offers", "enrollment_checkouts", "enrollment_payments", "student_enrollments",
        "package_entitlements", "payment_outcomes", "payment_outcome_deliveries"];
      const enrollmentRows = await admin.$queryRaw<Array<{ name: string; rls: boolean; owner: string; writes: boolean; reads: boolean; exposed: boolean }>>`
        SELECT c.relname AS name,c.relrowsecurity AS rls,pg_get_userbyid(c.relowner) AS owner,
          has_table_privilege('oak_api',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS writes,
          has_table_privilege('oak_api',c.oid,'SELECT') AS reads,
          EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) acl
            LEFT JOIN pg_roles grantee ON grantee.oid=acl.grantee
            WHERE acl.grantee=0 OR grantee.rolname IN ('anon','authenticated','service_role')) AS exposed
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname=ANY(${enrollmentTables}::text[])`;
      if (enrollmentRows.length !== enrollmentTables.length || enrollmentRows.some(row => !row.rls || row.owner !== "postgres" ||
        row.writes || row.exposed || row.reads !== (row.name !== "payment_outcome_deliveries"))) throw new Error();
      const unscoped = await runtime.$queryRaw<Array<{ visible: bigint }>>`SELECT
        (SELECT count(*) FROM public.training_offers)+(SELECT count(*) FROM public.enrollment_checkouts)+
        (SELECT count(*) FROM public.payment_receipts)+(SELECT count(*) FROM public.enrollment_payments)+(SELECT count(*) FROM public.student_enrollments)+
        (SELECT count(*) FROM public.package_entitlements)+(SELECT count(*) FROM public.payment_outcomes) AS visible`;
      if (unscoped[0]?.visible !== 0n) throw new Error();
      stage = "enrollment function owner and execution boundary";
      const owner = await admin.$queryRaw<Array<{ safe: boolean }>>`SELECT
        NOT (rolcanlogin OR rolinherit OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
        AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid)
        AND NOT pg_has_role('oak_api',r.oid,'MEMBER') AS safe FROM pg_roles r WHERE rolname='oak_enrollment_owner'`;
      if (owner.length !== 1 || owner[0]?.safe !== true) throw new Error();
      const functions = await admin.$queryRaw<Array<{ name: string; owner: string; definer: boolean; fixed: boolean; runtime: boolean; exposed: boolean }>>`
        SELECT p.proname AS name,pg_get_userbyid(p.proowner) AS owner,p.prosecdef AS definer,
          coalesce('search_path=pg_catalog, pg_temp'=ANY(p.proconfig),false) AS fixed,
          has_function_privilege('oak_api',p.oid,'EXECUTE') AS runtime,
          EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
            LEFT JOIN pg_roles grantee ON grantee.oid=acl.grantee
            WHERE acl.privilege_type='EXECUTE' AND (acl.grantee=0 OR grantee.rolname IN('anon','authenticated','service_role'))) AS exposed
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN
          ('oak_enrollment_student','oak_enrollment_audit','oak_enrollment_offers','oak_enrollment_checkout','oak_enrollment_submit')`;
      const entryPoints = ["oak_enrollment_offers", "oak_enrollment_checkout"];
      if (functions.length !== 5 || functions.some(row => row.owner !== "oak_enrollment_owner" || !row.fixed || row.exposed ||
        row.runtime !== entryPoints.includes(row.name) || row.definer !== [...entryPoints, "oak_enrollment_submit"].includes(row.name))) throw new Error();
      stage = "Admin payment decision function security";
      const decisions = await admin.$queryRaw<Array<{ name: string; owner: string; definer: boolean; fixed: boolean; runtime: boolean; exposed: boolean }>>`
        SELECT p.proname AS name,pg_get_userbyid(p.proowner) AS owner,p.prosecdef AS definer,
          p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']::text[] AS fixed,
          has_function_privilege('oak_api',p.oid,'EXECUTE') AS runtime,
          EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
            LEFT JOIN pg_roles grantee ON grantee.oid=acl.grantee
            WHERE acl.privilege_type='EXECUTE' AND (acl.grantee=0 OR grantee.rolname IN('anon','authenticated','service_role'))) AS exposed
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
          AND p.proname IN('oak_package_month_end','oak_payment_audit','oak_payment_decide')`;
      if (decisions.length !== 3 || decisions.some(row => row.owner !== "oak_enrollment_owner" || !row.fixed || row.exposed ||
        row.runtime !== (row.name !== "oak_payment_audit") || row.definer !== (row.name === "oak_payment_decide"))) throw new Error();
      stage = "payment outcome delivery security";
      const deliveryFunctions = await admin.$queryRaw<Array<{ name: string; safe: boolean }>>`
        SELECT p.proname AS name,pg_get_userbyid(p.proowner)='oak_enrollment_owner'
          AND coalesce('search_path=pg_catalog, pg_temp'=ANY(p.proconfig),false)
          AND p.prosecdef=(p.proname<>'oak_payment_delivery_intent')
          AND has_function_privilege('oak_api',p.oid,'EXECUTE')=(p.proname<>'oak_payment_delivery_intent')
          AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
            LEFT JOIN pg_roles grantee ON grantee.oid=acl.grantee
            WHERE acl.privilege_type='EXECUTE' AND (acl.grantee=0 OR grantee.rolname IN('anon','authenticated','service_role'))) AS safe
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
          AND p.proname IN('oak_payment_delivery_intent','oak_payment_delivery_status','oak_payment_delivery_claim','oak_payment_delivery_result')`;
      if (deliveryFunctions.length !== 4 || deliveryFunctions.some(row => !row.safe)) throw new Error();
      stage = "training fee function security";
      const feeFunctions = await admin.$queryRaw<Array<{ safe: boolean }>>`
        SELECT pg_get_userbyid(p.proowner)='oak_enrollment_owner' AND p.prosecdef
          AND coalesce('search_path=pg_catalog, pg_temp'=ANY(p.proconfig),false)
          AND has_function_privilege('oak_api',p.oid,'EXECUTE')
          AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
            LEFT JOIN pg_roles grantee ON grantee.oid=acl.grantee
            WHERE acl.privilege_type='EXECUTE' AND (acl.grantee=0 OR grantee.rolname IN('anon','authenticated','service_role'))) AS safe
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname IN('oak_training_offers','oak_training_fee')`;
      if (feeFunctions.length !== 2 || feeFunctions.some(row => !row.safe)) throw new Error();
      console.log("Enrollment table/function security passed. Pending claims do not activate packages; synthetic destinations are development-only.");
      stage = "payment receipt staging security";
      await checkPaymentReceiptSecurity(admin, "oak_api");
      stage = "attendance foundation security";
      await checkAttendanceFoundationSecurity(admin, "oak_api");
      console.log("Attendance accounting security passed. Versioned Admin medical review earns future-only credits; medical credits are applied only to confirmed renewals.");
      console.log("Payment receipt security passed. New claims require Ready evidence; historical payments retain legacy viewing/replay.");
      stage = "scheduling foundation security";
      await checkSchedulingFoundationSecurity(admin, "oak_api");
      await checkModule3SchedulingSecurity(admin, "oak_api");
      await checkEliteFoundationSecurity(admin);
      await checkProfilePhotoReplacementSecurity(admin);
      await checkInitialBeltSecurity(admin);
      const unscopedSchedule = await runtime.$queryRaw<Array<{ visible: bigint }>>`SELECT
        (SELECT count(*) FROM public.group_training_sessions)+(SELECT count(*) FROM public.session_assignments)+
        (SELECT count(*) FROM public.schedule_recipient_events) AS visible`;
      if (unscopedSchedule[0]?.visible !== 0n) throw new Error();
      console.log("Scheduling security passed. Historical weekly/seat counts retained; settled attendance is not reserved twice.");
      stage = "renewal foundation security";
      await checkRenewalFoundationSecurity(admin, "oak_api", detail => console.error(detail));
      stage = "renewal outcome consistency";
      await checkActiveRenewalDeployment(admin);
      console.log("Renewal security passed. Renewal decisions, current packages and medical-credit redemptions are consistent.");
      console.log("Registration migrations and table security checkpoint passed. Provider/upload acceptance is a separate check.");
    } else console.log("Read-only checkpoint passed. No migrations applied; pending registration features remain blocked until deployment.");
  }
} catch {
  console.error(`Registration development checkpoint failed at ${stage}. Stop and report this safe message; do not reset or manually change migration history.`);
  process.exitCode = 1;
} finally {
  await Promise.all([admin?.$disconnect(), runtime?.$disconnect()]);
}
