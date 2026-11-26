import { checkModule3SchedulingSecurity } from "../../scripts/helpers/module-3-scheduling-security.js";
import { checkEliteFoundationSecurity } from "../../scripts/helpers/elite-security.js";
import { checkProfilePhotoReplacementSecurity } from "../../scripts/helpers/profile-photo-security.js";
import { checkInitialBeltSecurity } from "../../scripts/helpers/initial-belt-security.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PrismaClient, Prisma } from "@prisma/client";
import { withSession } from "../../src/lib/prisma.js";
import { hashPassword } from "../../src/modules/auth/password.service.js";
import { SCHEDULING_TABLES, checkSchedulingFoundationSecurity, type SchedulingTable } from "../../scripts/helpers/scheduling-security.js";
import { checkPaymentReceiptSecurity } from "../../scripts/helpers/payment-receipt-security.js";
import { ATTENDANCE_TABLES, checkAttendanceFoundationSecurity, type AttendanceTable } from "../../scripts/helpers/attendance-security.js";
import { RENEWAL_TABLES, checkRenewalFoundationSecurity, checkRenewalMigrationHistory, type RenewalTable } from "../../scripts/helpers/renewal-security.js";
import { REVIEWED_MIGRATIONS } from "../../scripts/helpers/migration-manifest.js";
import { validateEnrollmentHistory, type MigrationHistoryRow } from "../../scripts/helpers/enrollment-migration-history.js";
import { readFileSync, readdirSync } from "node:fs";

function localUrl(value: string | undefined, username: string, connections: number): string {
  try {
    const url = new URL(value ?? "");
    if (!["postgres:", "postgresql:"].includes(url.protocol) || url.hostname !== "127.0.0.1" ||
      url.port !== "55432" || url.pathname !== "/oak_auth_test" ||
      decodeURIComponent(url.username) !== username || !url.password ||
      url.hash || [...url.searchParams.keys()].some((key) => key !== "connection_limit")) throw 0;
    url.searchParams.set("connection_limit", String(connections));
    return url.toString();
  } catch { throw new Error("Dedicated local test database URLs are required; see README T031."); }
}

/**
 * Construct real restricted/privileged clients without opening a connection.
 * @param options Use eight connections only for dedicated concurrent audit/session tests.
 * @returns Synthetic actors, clients, lifecycle and verified session helper.
 * @throws Safe configuration errors before any connection if local URL guards fail.
 * @remarks connect additionally verifies marker/roles/migrations/empty sandbox. Cleanup
 * deletes only this fixture's records after checking for unexpected data; never truncates.
 */
export function createSecurityDatabase(options: { concurrency?: boolean } = {}) {
  const runtimeUrl = localUrl(process.env.TEST_DATABASE_URL, "oak_api_test", options.concurrency ? 8 : 1);
  const adminUrl = localUrl(process.env.TEST_DIRECT_URL, "postgres", 1);
  const runtime = new PrismaClient({ datasources: { db: { url: runtimeUrl } }, log: [], errorFormat: "minimal" });
  const admin = new PrismaClient({ datasources: { db: { url: adminUrl } }, log: [], errorFormat: "minimal" });
  const alice = { id: randomUUID(), displayName: "Synthetic Alice" };
  const bob = { id: randomUUID(), displayName: "Synthetic Bob" };
  const actor = { id: randomUUID(), displayName: "Synthetic Administrator" };
  const aliceOtherSession = { id: randomUUID() };
  const bobSession = { id: randomUUID() };
  const ids: string[] = [alice.id, bob.id, actor.id];
  const emails = ids.map((id) => `${id}@example.test`);
  const registrationOperations: string[] = [];
  const enrollmentOfferIds: string[] = [];
  const profilePhotoOperations = new Set<string>();
  const schedulingIds = new Map<SchedulingTable, Set<string>>(SCHEDULING_TABLES.map(table => [table, new Set<string>()]));
  const attendanceIds = new Map<AttendanceTable, Set<string>>(ATTENDANCE_TABLES.map(table => [table, new Set<string>()]));
  const renewalIds = new Map<RenewalTable, Set<string>>(RENEWAL_TABLES.map(table => [table, new Set<string>()]));
  const hashes = new Map<string, string>(ids.map((id) => [id, randomBytes(32).toString("hex")]));
  let ready = false;
  let digest: string;
  // Children first; SQL identifiers are fixed here, never supplied by a test/request.
  const registrationChildren = ["trial_slot_change_emails", "registration_submission_emails", "email_deliveries", "trial_assessments", "registration_documents",
    "consent_evidence", "student_profiles", "registration_capabilities", "email_verification_challenges"] as const;

  async function clean(): Promise<void> {
    await admin.$transaction(async (tx) => {
      const outsiders = await Promise.all([
        tx.user.count({ where: { id: { notIn: ids } } }),
        tx.session.count({ where: { userId: { notIn: ids } } }),
        tx.auditLog.count({ where: { userId: { notIn: ids } } }),
        tx.signInAttempt.count({ where: { email: { notIn: emails } } }),
      ]);
      if (outsiders.some((count) => count !== 0)) throw new Error("Unexpected sandbox records; cleanup refused.");
      const photos = await tx.studentProfilePhoto.findMany({select:{userId:true,operationId:true}});
      if (photos.some(row=>!ids.includes(row.userId) || !profilePhotoOperations.has(row.operationId))) {
        throw new Error("Unowned Profile photo attempt; cleanup refused.");
      }
      // Validate every medical dependency before any deletion; matching a Student
      // identity never establishes ownership of an attendance/medical record.
      for (const table of ATTENDANCE_TABLES) {
        const owned = attendanceIds.get(table)!;
        const key = table.endsWith("_operations") ? '"operationId"' : 'id';
        const found = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT ${Prisma.raw(key)} AS id FROM ${Prisma.raw(`public.${table}`)}`);
        if (found.some(row => !owned.has(row.id))) throw new Error("Unowned attendance dependency; cleanup refused.");
      }
      // Check all scheduling ownership before deleting anything, including shared resource rows.
      for (const table of SCHEDULING_TABLES) {
        const owned = [...schedulingIds.get(table)!];
        const key = table === "scheduling_operations" ? '"operationId"' : 'id';
        const found = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT ${Prisma.raw(key)} AS id FROM ${Prisma.raw(`public.${table}`)}`);
        if (found.some(row => !owned.includes(row.id))) throw new Error("Unowned scheduling data; cleanup refused.");
      }
      const enrollmentTables = ["payment_receipts", "enrollment_checkouts", "enrollment_payments", "student_enrollments",
        "package_entitlements", "payment_outcomes", "initial_white_belt_awards"] as const;
      for (const table of enrollmentTables) {
        const count = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
          SELECT count(*) AS count FROM ${Prisma.raw(`public.${table}`)}
          WHERE "userId"::text NOT IN (${Prisma.join(ids)})`);
        if (count[0]?.count !== 0n) throw new Error("Unexpected enrollment data; cleanup refused.");
      }
      const invalidAwards=await tx.$queryRaw<Array<{count:bigint}>>`SELECT count(*) AS count FROM public.initial_white_belt_awards a
        LEFT JOIN public.student_enrollments e ON e.id=a."enrollmentId" AND e."userId"=a."userId"
        LEFT JOIN public.enrollment_payments p ON p.id=a."paymentId" AND p.id=e."paymentId" AND p."userId"=a."userId"
        LEFT JOIN public.enrollment_checkouts c ON c.id=p."checkoutId" AND c."userId"=a."userId"
        WHERE e.id IS NULL OR p.id IS NULL OR c.id IS NULL OR p.purpose<>'FIRST' OR p.status<>'CONFIRMED'
          OR c."studentType"<>'NEW_WHITE_BELT' OR c."offerCode"<>'MODULE_1_GROUP'
          OR a."actorId" IS DISTINCT FROM p."decidedBy" OR a."awardedAt" IS DISTINCT FROM p."decidedAt"`;
      if(invalidAwards[0]?.count!==0n) throw new Error("Unexpected initial belt source; cleanup refused.");
      // New feature records need explicit generated-ID ownership, even when their
      // Student happens to be ours. Initial awards above and first pointers below
      // are automatic children, checked against their exact unchanged payment source.
      for (const table of RENEWAL_TABLES) {
        const key = table === "module_progress_operations" ? '"operationId"' : table === "renewal_checkout_context" ? '"checkoutId"' : table === "enrollment_current_package" ? '"enrollmentId"' : 'id';
        const owner = table === "medical_credit_redemptions" ? '"studentId"' : '"userId"';
        const filter = table === "package_entitlements" ? "WHERE kind='RENEWAL'" : ["enrollment_checkouts", "enrollment_payments"].includes(table) ? "WHERE purpose='RENEWAL'" : "";
        const rows = await tx.$queryRaw<Array<{ id: string; owner: string }>>(Prisma.sql`SELECT ${Prisma.raw(key)} AS id,${Prisma.raw(owner)} AS owner FROM ${Prisma.raw(`public.${table}`)} ${Prisma.raw(filter)}`);
        if (rows.some(row => !ids.includes(row.owner) || (table !== "enrollment_current_package" && !renewalIds.get(table)!.has(row.id)))) {
          throw new Error("Unowned renewal dependency; cleanup refused.");
        }
      }
      const registeredPointers = [...renewalIds.get("enrollment_current_package")!];
      const pointerNeedsReview = registeredPointers.length
        ? Prisma.sql`c."enrollmentId"::text NOT IN (${Prisma.join(registeredPointers)})` : Prisma.sql`true`;
      const invalidPointers = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
        SELECT count(*) AS count FROM public.enrollment_current_package c
        WHERE c."userId"::text NOT IN (${Prisma.join(ids)}) OR (${pointerNeedsReview} AND
          (c."cycleNumber"<>0 OR c.version<>1 OR NOT EXISTS(SELECT 1 FROM public.student_enrollments e JOIN public.package_entitlements p
            ON p."enrollmentId"=e.id AND p."userId"=e."userId"
            WHERE e.id=c."enrollmentId" AND e."userId"=c."userId" AND p.id=c."entitlementId"
              AND p.kind='FIRST' AND p."cycleNumber"=0 AND p."startsAt"=c."updatedAt")))`);
      if (invalidPointers[0]?.count !== 0n) throw new Error("Unexpected current package pointer; cleanup refused.");
      const offers = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM public.training_offers`;
      if (offers.some(row => !enrollmentOfferIds.includes(row.id))) throw new Error("Unowned offer; cleanup refused.");
      const foreignDeliveries = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
        SELECT count(*) AS count FROM public.payment_outcome_deliveries d
        WHERE NOT EXISTS(SELECT 1 FROM public.payment_outcomes o WHERE o.id=d."outcomeId"
          AND o."userId"::text IN (${Prisma.join(ids)}))`);
      if (foreignDeliveries[0]?.count !== 0n) throw new Error("Unowned payment delivery; cleanup refused.");
      const applications = await tx.registrationApplication.findMany({ select: { id: true, userId: true } });
      if (applications.some((row) => !ids.includes(row.userId))) {
        throw new Error("Unexpected registration records; cleanup refused.");
      }
      if (await tx.registrationDecoyFlow.count({ where: { startOperationId: { notIn: registrationOperations } } }) !== 0) {
        throw new Error("Unexpected decoy flow; cleanup refused.");
      }
      // Check every child table before deleting anything. Never clean another fixture's
      // application merely because its account shares a synthetic email suffix.
      for (const table of registrationChildren) {
        const counts = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
          SELECT count(*) AS count FROM ${Prisma.raw(`public.${table}`)}
          WHERE "applicationId" NOT IN (SELECT id FROM public.registration_applications
            WHERE "userId"::text IN (${Prisma.join(ids)}))`);
        if (counts[0]?.count !== 0n) throw new Error("Unexpected registration children; cleanup refused.");
      }
      // Redemption first, then module event/projection cycles, then immutable
      // renewal parents. The latest-module FK stays deferred until its projection
      // is also removed. All ownership checks above precede the first deletion.
      for (const table of ["medical_credit_redemptions", "module_progress_revisions", "module_progress_operations", "module_progress", "renewal_activations", "renewal_checkout_context"] as const) {
        const owned = [...renewalIds.get(table)!];
        const key = table === "module_progress_operations" ? '"operationId"' : table === "renewal_checkout_context" ? '"checkoutId"' : 'id';
        if (owned.length) await tx.$executeRaw(Prisma.sql`DELETE FROM ${Prisma.raw(`public.${table}`)} WHERE ${Prisma.raw(key)}::text IN (${Prisma.join(owned)})`);
      }
      for (const table of ATTENDANCE_TABLES) {
        const owned = [...attendanceIds.get(table)!];
        const key = table.endsWith("_operations") ? '"operationId"' : 'id';
        if (owned.length) await tx.$executeRaw(Prisma.sql`DELETE FROM ${Prisma.raw(`public.${table}`)} WHERE ${Prisma.raw(key)}::text IN (${Prisma.join(owned)})`);
      }
      for (const table of ["schedule_recipient_events", "schedule_revisions", "scheduling_operations", "session_assignments",
        "group_training_sessions", "scheduling_availability", "scheduling_coaches", "training_areas", "scheduling_age_bands"] as const) {
        const owned = [...schedulingIds.get(table)!];
        const key = table === "scheduling_operations" ? '"operationId"' : 'id';
        if (owned.length) await tx.$executeRaw(Prisma.sql`DELETE FROM ${Prisma.raw(`public.${table}`)} WHERE ${Prisma.raw(key)}::text IN (${Prisma.join(owned)})`);
      }
      await tx.studentProfilePhoto.deleteMany({where:{userId:{in:ids},operationId:{in:[...profilePhotoOperations]}}});
      await tx.auditLog.deleteMany({ where: { userId: { in: ids } } });
      await tx.$executeRaw(Prisma.sql`DELETE FROM public.payment_outcome_deliveries
        WHERE "outcomeId" IN (SELECT id FROM public.payment_outcomes WHERE "userId"::text IN (${Prisma.join(ids)}))`);
      for (const table of ["initial_white_belt_awards", "payment_receipts", "payment_outcomes", "enrollment_current_package", "package_entitlements", "student_enrollments", "enrollment_payments", "enrollment_checkouts"]) {
        await tx.$executeRaw(Prisma.sql`DELETE FROM ${Prisma.raw(`public.${table}`)} WHERE "userId"::text IN (${Prisma.join(ids)})`);
      }
      if (enrollmentOfferIds.length) await tx.$executeRaw(Prisma.sql`DELETE FROM public.training_offers WHERE id::text IN (${Prisma.join(enrollmentOfferIds)})`);
      await tx.registrationDecoyFlow.deleteMany({ where: { startOperationId: { in: registrationOperations } } });
      for (const table of registrationChildren) {
        await tx.$executeRaw(Prisma.sql`DELETE FROM ${Prisma.raw(`public.${table}`)}
          WHERE "applicationId" IN (SELECT id FROM public.registration_applications
            WHERE "userId"::text IN (${Prisma.join(ids)}))`);
      }
      await tx.registrationTrialChoice.deleteMany({
        where: { application: { userId: { in: ids } } },
      });
      await tx.registrationApplication.deleteMany({ where: { userId: { in: ids } } });
      await tx.signInAttempt.deleteMany({ where: { email: { in: emails } } });
      await tx.session.deleteMany({ where: { userId: { in: ids } } });
      await tx.user.deleteMany({ where: { id: { in: ids } } });
    });
  }

  return {
    /** Restricted runtime client, single connection unless concurrency was explicitly requested. */
    runtime,
    /** Privileged fixture client, never used by application callbacks. */
    admin,
    /** Synthetic Student identity; never real participant data. */
    alice,
    /** Second synthetic Student identity for isolation assertions. */
    bob,
    /** Synthetic Administrator with an independently verified context session. */
    actor,
    /** Second Alice-owned session, distinct from her context session. */
    aliceOtherSession,
    /** Bob-owned session for cross-account revocation checks. */
    bobSession,
    /** Register an explicit synthetic offer UUID before inserting it; never claims existing offers. */
    ownEnrollmentOffer(id: string): void {
      if (!ready || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("Synthetic offer ownership refused.");
      if (!enrollmentOfferIds.includes(id)) enrollmentOfferIds.push(id);
    },
    /** Reserve a generated operation before a replacement service may write it; never adopt discovered attempts. */
    ownProfilePhotoOperation(id:string):void {
      if(!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw new Error("Profile photo operation ownership refused.");
      profilePhotoOperations.add(id.toLowerCase());
    },
    /** Register a generated fixture ID before insertion or from this fixture's verified mutation receipt; never adopts existing data. */
    ownAttendanceRecord(table: AttendanceTable, id: string): void {
      if (!ready || !attendanceIds.has(table) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw new Error("Attendance fixture ownership refused.");
      attendanceIds.get(table)!.add(id.toLowerCase());
    },
    /** Register only generated new/renewal IDs or this fixture's authenticated original receipt; never discover/adopt preexisting rows. */
    ownRenewalRecord(table: RenewalTable, id: string): void {
      if (!ready || !renewalIds.has(table) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw new Error("Renewal fixture ownership refused.");
      renewalIds.get(table)!.add(id.toLowerCase());
    },
    /** Register generated fixture UUIDs before insertion or IDs from this fixture's authenticated create receipt; never adopts preexisting rows. */
    ownSchedulingRecord(table: SchedulingTable, id: string): void {
      if (!ready || !schedulingIds.has(table) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) throw new Error("Scheduling fixture ownership refused.");
      schedulingIds.get(table)!.add(id.toLowerCase());
    },
    /** Register only a test-created synthetic account UUID/email for this fixture's owned cleanup. */
    ownCreatedUser(id: string, email: string): void {
      if (!ready || !/^[0-9a-f-]{36}$/.test(id) || !/^[0-9a-f-]{36}@example\.test$/.test(email)) {
        throw new Error("Synthetic fixture ownership registration refused.");
      }
      if (!ids.includes(id)) ids.push(id);
      if (!emails.includes(email)) emails.push(email);
    },
    /** Register a generated request operation before creating/rotating a non-authorizing decoy. */
    ownRegistrationOperation(id: string): void {
      if (!ready || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("Synthetic operation registration refused.");
      if (!registrationOperations.includes(id)) registrationOperations.push(id);
    },
    /** Validate explicit opt-in, local database identity, marker, privileges and migrations before writes. */
    async connect(): Promise<void> {
      if (process.env.NODE_ENV !== "test" || process.env.TEST_ALLOW_RESET !== "LOCAL_OAK_AUTH_TEST_ONLY") {
        throw new Error("Explicit disposable-test reset opt-in required.");
      }
      let stage = "database identity";
      try {
        const [adminIdentity, runtimeIdentity] = await Promise.all([
          admin.$queryRaw<Array<{ db: string; role: string }>>`SELECT current_database() AS db, current_user AS role`,
          runtime.$queryRaw<Array<{ db: string; role: string }>>`SELECT current_database() AS db, current_user AS role`,
        ]);
        if (adminIdentity[0]?.db !== "oak_auth_test" || adminIdentity[0]?.role !== "postgres" ||
          runtimeIdentity[0]?.db !== "oak_auth_test" || runtimeIdentity[0]?.role !== "oak_api_test") throw 0;
        stage = "disposable marker";
        const marker = await admin.$queryRaw<Array<{ name: string }>>`SELECT name FROM oak_test_control.marker`;
        if (marker.length !== 1 || marker[0]?.name !== "oak_auth_test_v1") throw 0;
        stage = "runtime role";
        const roles = await runtime.$queryRaw<Array<{ safe: boolean }>>`
          SELECT NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
            AND pg_has_role(current_user, 'oak_runtime', 'MEMBER') AS safe
          FROM pg_roles WHERE rolname = current_user`;
        if (roles.length !== 1 || roles[0]?.safe !== true) throw 0;
        stage = "runtime authority";
        const authority = await runtime.$queryRaw<Array<{ owned: bigint; extra: bigint; audit_mutation: boolean }>>`
          SELECT (SELECT count(*) FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner
            WHERE r.rolname=current_user AND c.relkind IN ('r','p')) AS owned,
            (SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid
             JOIN pg_roles member ON member.oid=m.member
             WHERE member.rolname=current_user AND r.rolname <> 'oak_runtime') AS extra,
            (has_table_privilege(current_user,'public.audit_logs','UPDATE') OR
             has_table_privilege(current_user,'public.audit_logs','DELETE') OR
             has_table_privilege(current_user,'public.audit_logs','TRUNCATE')) AS audit_mutation`;
        if (authority[0]?.owned !== 0n || authority[0]?.extra !== 0n || authority[0]?.audit_mutation !== false) throw 0;
        stage = "migration prerequisites";
        const local = readdirSync(new URL("../../prisma/migrations/", import.meta.url), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
        if (JSON.stringify(local) !== JSON.stringify(REVIEWED_MIGRATIONS)) throw 0;
        const migrations = await admin.$queryRaw<MigrationHistoryRow[]>`
          SELECT migration_name,checksum,finished_at,rolled_back_at,applied_steps_count FROM public._prisma_migrations ORDER BY migration_name`;
        const checksum = createHash("sha256").update(readFileSync(new URL("../../prisma/migrations/20261109090200_student_enrollment/migration.sql", import.meta.url))).digest("hex");
        const recoveryChecksum = createHash("sha256").update(readFileSync(new URL(
          "../../prisma/migrations/20261118090200_student_password_recovery/migration.sql", import.meta.url))).digest("hex");
        if (validateEnrollmentHistory(migrations, REVIEWED_MIGRATIONS, checksum, false, recoveryChecksum).completed !== REVIEWED_MIGRATIONS.length) throw 0;
        checkRenewalMigrationHistory(migrations);
        stage = "renewal foundation security";
        await checkRenewalFoundationSecurity(runtime, "oak_api_test");
        stage = "scheduling security";
        await checkSchedulingFoundationSecurity(runtime, "oak_api_test");
        await checkModule3SchedulingSecurity(runtime, "oak_api_test");
        stage = "Elite catalog security";
        await checkEliteFoundationSecurity(runtime);
        stage = "Profile photo replacement security";
        await checkProfilePhotoReplacementSecurity(runtime);
        await checkInitialBeltSecurity(runtime);
        stage = "receipt security";
        await checkPaymentReceiptSecurity(runtime, "oak_api_test");
        stage = "attendance foundation security";
        await checkAttendanceFoundationSecurity(runtime, "oak_api_test");
        stage = "enrollment security";
        const enrollmentSecurity = await runtime.$queryRaw<Array<{ safe: boolean }>>`
          SELECT NOT pg_has_role(current_user,'oak_enrollment_owner','MEMBER') AND
           NOT pg_has_role('oak_runtime','oak_enrollment_owner','MEMBER') AND
           (SELECT count(*)=8 AND bool_and(c.relrowsecurity AND NOT has_table_privilege(current_user,c.oid,'INSERT')
             AND NOT has_table_privilege(current_user,c.oid,'UPDATE') AND NOT has_table_privilege(current_user,c.oid,'DELETE')
             AND NOT has_table_privilege(current_user,c.oid,'TRUNCATE')) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='public' AND c.relname IN('payment_receipts','training_offers','enrollment_checkouts','enrollment_payments',
              'student_enrollments','package_entitlements','payment_outcomes','payment_outcome_deliveries')) AS safe`;
        if (enrollmentSecurity[0]?.safe !== true) throw 0;
        stage = "registration security";
        const registrationSecurity = await runtime.$queryRaw<Array<{ safe: boolean }>>`
          SELECT NOT pg_has_role(current_user, 'oak_registration_owner', 'MEMBER')
            AND NOT pg_has_role('oak_runtime', 'oak_registration_owner', 'MEMBER')
            AND (SELECT count(*) = 8 AND bool_and(c.relrowsecurity
              AND c.relowner <> 'oak_registration_owner'::regrole
              AND NOT has_table_privilege(current_user,c.oid,'INSERT')
              AND NOT has_table_privilege(current_user,c.oid,'UPDATE')
              AND NOT has_table_privilege(current_user,c.oid,'DELETE')
              AND NOT has_table_privilege(current_user,c.oid,'TRUNCATE'))
              FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
              WHERE n.nspname='public' AND c.relname IN ('registration_applications',
                'registration_capabilities','email_verification_challenges','student_profiles',
                'consent_evidence','registration_documents','trial_assessments','email_deliveries'))
            AND NOT has_table_privilege(current_user,'public.registration_capabilities','SELECT')
            AND NOT has_table_privilege(current_user,'public.email_verification_challenges','SELECT') AS safe`;
        if (registrationSecurity.length !== 1 || registrationSecurity[0]?.safe !== true) throw 0;
        stage = "decoy security";
        const decoySecurity = await runtime.$queryRaw<Array<{ safe: boolean }>>`
          SELECT relrowsecurity AND NOT has_table_privilege(current_user,oid,'SELECT')
            AND NOT has_table_privilege(current_user,oid,'INSERT')
            AND NOT has_table_privilege(current_user,oid,'UPDATE')
            AND NOT has_table_privilege(current_user,oid,'DELETE') AS safe
          FROM pg_class WHERE oid='public.registration_decoy_flows'::regclass`;
        if (decoySecurity[0]?.safe !== true) throw 0;
        stage = "owned sandbox cleanup";
        await clean();
        stage = "password fixture initialization";
        digest = await hashPassword("synthetic-fixture-password-only");
        ready = true;
      } catch {
        throw new Error(`Disposable database preflight failed at ${stage}; no shared database is permitted. See README T031.`);
      }
    },
    /** Reset only validated synthetic fixture records, then seed current role/idle-compatible data. */
    async reset(): Promise<void> {
      if (!ready) throw new Error("Test database is not validated.");
      await clean();
      // The empty-target preflight and prior cleanup ran before reserving these IDs.
      // Lazy catalog calls may create these exact new defaults; never adopt discovered rows.
      for (const suffix of ["1", "2", "3"]) {
        const id = `01500000-0000-4000-8000-00000000000${suffix}`;
        if (!enrollmentOfferIds.includes(id)) enrollmentOfferIds.push(id);
      }
      await admin.$transaction(async (tx) => {
        for (const [index, identity] of [alice, bob, actor].entries()) {
          await tx.user.create({ data: { ...identity, email: emails[index]!, passwordHash: digest,
            role: identity.id === actor.id ? "ADMIN" : "STUDENT", status: "ACTIVE", emailVerifiedAt: new Date() } });
          const sessionId = identity.id === bob.id ? bobSession.id : randomUUID();
          await tx.$executeRaw`INSERT INTO public.sessions
            (id,"tokenHash","userId","createdAt","lastActivityAt","idleExpiresAt","expiresAt") VALUES
            (${sessionId}::uuid,${hashes.get(identity.id)!},${identity.id}::uuid,
             CURRENT_TIMESTAMP AT TIME ZONE 'UTC',CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
             (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '30 minutes',
             (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '8 hours')`;
        }
        await tx.$executeRaw`INSERT INTO public.sessions
          (id,"tokenHash","userId","createdAt","lastActivityAt","idleExpiresAt","expiresAt") VALUES
          (${aliceOtherSession.id}::uuid,${randomBytes(32).toString("hex")},${alice.id}::uuid,
           CURRENT_TIMESTAMP AT TIME ZONE 'UTC',CURRENT_TIMESTAMP AT TIME ZONE 'UTC',
           (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '30 minutes',
           (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '8 hours')`;
        await tx.signInAttempt.create({ data: { email: emails[0]!, ipAddress: "127.0.0.1", succeeded: true } });
      });
    },
    /** Resolve only fixture-owned session hashes and run the real scoped helper on the restricted client. */
    async asUser<T>(userId: string, callback: (tx: Prisma.TransactionClient) => Promise<T>,
      activity: "background" | "interactive" = "background"): Promise<T> {
      const hash = hashes.get(userId);
      if (!ready || !hash) throw new Error("Unknown fixture principal.");
      return withSession(hash, async (tx) => callback(tx), runtime, activity);
    },
    /** Remove only validated owned fixtures and disconnect both clients, including after failed setup. */
    async close(): Promise<void> {
      try { if (ready) await clean(); }
      finally { ready = false; await Promise.all([runtime.$disconnect(), admin.$disconnect()]); }
    },
  };
}
