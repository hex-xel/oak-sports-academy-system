import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { loadEnvFile } from "node:process";
import { PrismaClient } from "@prisma/client";
import { registrationDevelopmentUrl } from "./helpers/registration-development-target.js";
import { REVIEWED_MIGRATIONS } from "./helpers/migration-manifest.js";
import { verifyPassword } from "../src/modules/auth/password.service.js";

// Owner-run inspection only. No seed, reset, provider call, password change or SQL mutation.
let stage = "development configuration";
let db: PrismaClient | undefined;
try {
  if (process.env.NODE_ENV === "production" || process.argv.slice(2).join(" ") !== "--inspect-development") throw new Error();
  for (const name of [".env", ".env.seed"]) {
    const path = new URL(`../${name}`, import.meta.url);
    if (existsSync(path)) loadEnvFile(path);
  }
  if (process.env.NODE_ENV !== "development") throw new Error();
  const url = registrationDevelopmentUrl(process.env.DIRECT_URL, "postgres");
  const password = process.env.SEED_PASSWORD;
  db = new PrismaClient({ datasources: { db: { url } }, log: [], errorFormat: "minimal" });
  const report = await db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL statement_timeout='15s'`;
    stage = "development database identity";
    const [identity] = await tx.$queryRaw<Array<{ db: string; role: string }>>`SELECT current_database() AS db,current_user AS role`;
    if (identity?.db !== "postgres" || identity.role !== "postgres") throw new Error();
    stage = "reviewed migrations";
    const migrations = await tx.$queryRaw<Array<{ migration_name: string }>>`
      SELECT migration_name FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
    const applied = new Set(migrations.map(row => row.migration_name));
    const missing = REVIEWED_MIGRATIONS.filter(name => !applied.has(name));
    if (missing.length) return { inspectedAt: new Date().toISOString(), missingMigrations: missing, accounts: [], candidates: [], prerequisites: null };
    stage = "synthetic account inventory";
    const fixed = ["pending.student@example.test", "training.a20-module1-weekday-2x-1@example.test", "training.a8-kyorugi-weekend-3x-1@example.test",
      "renewal.repeat-module1@example.test", "renewal.start-module2@example.test", "renewal.experienced@example.test",
      ...[2, 3, 4].map(member => `training.a20-module1-weekday-2x-${member}@example.test`)];
    const users = await tx.user.findMany({
      where: { role: "STUDENT", email: { endsWith: "@example.test" }, OR: [
        { email: { in: fixed } }, { email: { startsWith: "trial-white-" } }, { email: { startsWith: "trial-experienced-" } },
        { email: { startsWith: "walkthrough." } },
      ] }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1000,
      select: { id: true, email: true, passwordHash: true, status: true, emailVerifiedAt: true,
        registration: { select: { id: true, status: true, stage: true, studentType: true, approvedAt: true,
          trial: { select: { startsAt: true, endsAt: true, noShow: true } },
          trialChoice: { select: { slotId: true } },
          documents: { where: { state: "ATTACHED" }, select: { slot: true } },
        } },
      },
    });
    const ids = users.map(user => user.id);
    const packages = await tx.enrollmentCurrentPackage.findMany({ where: { userId: { in: ids } }, include: { entitlement: true } });
    const progress = await tx.moduleProgress.findMany({ where: { userId: { in: ids } }, select: { userId: true, module: true, state: true } });
    const assignments = await tx.sessionAssignment.findMany({ where: { studentId: { in: ids }, state: "ACTIVE" },
      select: { id: true, studentId: true, session: { select: { id: true, startsAt: true, endsAt: true, state: true } } } });
    const credits = await tx.medicalCarryCredit.findMany({ where: { studentId: { in: ids } }, select: { studentId: true, state: true } });
    const admins = await tx.user.findMany({ where: { role: "ADMIN", status: "ACTIVE", emailVerifiedAt: { not: null } }, select: { email: true }, orderBy: { id: "asc" } });
    const coachRecords = await tx.schedulingCoach.findMany({ select: { id: true, displayName: true, active: true, version: true }, orderBy: { id: "asc" } });
    const heldClasses = await tx.groupTrainingSession.groupBy({ by: ["coachId"], where: { state: { not: "CANCELLED" }, endsAt: { gt: new Date() } }, _count: true });
    const coaches = coachRecords.filter(row => row.active).length;
    const areas = await tx.trainingArea.count({ where: { active: true } });
    const slots = await tx.trialSlot.count({ where: { active: true, startsAt: { gt: new Date() } } });
    const now = Date.now();
    const evaluations = await tx.$queryRaw<Array<{ userId: string; result: string; attempt: number }>>`
      SELECT e."userId",e.result,e.attempt FROM public.module_3_evaluations e
      JOIN public.users u ON u.id=e."userId" WHERE u.email IN ('renewal.start-module2@example.test','renewal.repeat-module1@example.test')
      OR (u.email LIKE 'walkthrough.%@example.test' AND u.role='STUDENT') ORDER BY e.attempt DESC`;
    const promotions = await tx.$queryRaw<Array<{ userId: string }>>`
      SELECT p."userId" FROM public.yellow_belt_promotions p JOIN public.users u ON u.id=p."userId"
      WHERE u.email IN ('renewal.start-module2@example.test','renewal.repeat-module1@example.test')
      OR (u.email LIKE 'walkthrough.%@example.test' AND u.role='STUDENT')`;
    const checked = new Map<string, boolean>();
    const passwordMatches = async (user: typeof users[number]) => {
      if (!checked.has(user.id)) checked.set(user.id, !!password && password.length >= 12 && password.length <= 128 && await verifyPassword(password, user.passwordHash));
      return checked.get(user.id)!;
    };
    const candidate = (user: typeof users[number]) => ({
      email: user.email, applicationId: user.registration?.id ?? null, status: user.status,
      registrationStatus: user.registration?.status ?? null, verified: !!user.emailVerifiedAt,
      trial: user.registration?.trial ?? null, selectedSlot: user.registration?.trialChoice?.slotId ?? null,
      attachedDocuments: user.registration?.documents.map(row => row.slot) ?? [],
      package: packages.find(row => row.userId === user.id)?.entitlement ?? null,
      modules: progress.filter(row => row.userId === user.id).map(({ module, state }) => ({ module, state })),
      publishedAssignments: assignments.filter(row => row.studentId === user.id && row.session.state === "PUBLISHED").map(row => ({
        assignmentId: row.id, sessionId: row.session.id, startsAt: row.session.startsAt, endsAt: row.session.endsAt,
        elapsed: row.session.endsAt.getTime() <= now,
      })),
      credits: credits.filter(row => row.studentId === user.id).map(row => row.state),
      evaluation: evaluations.find(row => row.userId === user.id) ?? null,
      promoted: promotions.some(row => row.userId === user.id),
    });
    type Row = { alias: string; email: string | null; readiness: string; reason: string };
    const accounts: Row[] = admins.map((row, index) => ({ alias: index ? `Admin ${index + 1}` : "Admin", email: row.email, readiness: "USE_EXISTING_ADMIN_PASSWORD", reason: "Active verified Admin; password is never inspected or reset." }));
    for (const [alias, prefix] of [["Fresh Registration", "registration-white"], ["Fresh Experienced Registration", "registration-experienced"]] as const) {
      let email: string;
      do { email = `walkthrough.${prefix}-${randomUUID().slice(0, 8)}@example.test`; }
      while (await tx.user.findUnique({ where: { email }, select: { id: true } }));
      accounts.push({ alias, email, readiness: "UNREGISTERED_ADDRESS", reason: "Use only for the registration walkthrough itself; no account was created and no email was sent." });
    }
    const used = new Set<string>();
    const preferredTrialEmails: Record<string, RegExp> = {
      Pending: /^walkthrough\.white-trial-[0-9a-f]{8}@example\.test$/,
      "White Trial": /^walkthrough\.white-trial-[0-9a-f]{8}@example\.test$/,
      "Experienced Trial": /^walkthrough\.experienced-trial-[0-9a-f]{8}@example\.test$/,
      "Rejected Trial": /^walkthrough\.reject-trial-[0-9a-f]{8}@example\.test$/,
      "No-show Trial": /^walkthrough\.no-show-[0-9a-f]{8}@example\.test$/,
      "No-show with comments": /^walkthrough\.no-show-comments-[0-9a-f]{8}@example\.test$/,
    };
    const pick = async (alias: string, predicate: (user: typeof users[number]) => boolean, reason: string, unique = false) => {
      const eligible = users.filter(user => predicate(user) && (!unique || !used.has(user.id)));
      // Keep branch names stable without overriding eligibility or reusing a decision account.
      const preferred = preferredTrialEmails[alias];
      if (preferred) eligible.sort((a, b) => Number(preferred.test(b.email)) - Number(preferred.test(a.email)));
      for (const user of eligible.slice(0, 20)) if (await passwordMatches(user)) {
        if (unique) used.add(user.id);
        accounts.push({ alias, email: user.email, readiness: "PRECONDITIONS_FOUND", reason }); return;
      }
      accounts.push({ alias, email: null, readiness: eligible.length ? "PASSWORD_NOT_CONFIRMED" : "NEEDS_FIXTURE", reason: eligible.length ? "Matching state exists, but its password does not match the private SEED_PASSWORD. Do not reset consumed accounts; stage a separate fixture." : reason });
    };
    const trialReady = (user: typeof users[number]) => user.status === "PENDING_APPROVAL" && !!user.emailVerifiedAt && user.registration?.stage === "SUBMITTED" && user.registration.status === "FREE_TRIAL_SCHEDULED" && !!user.registration.trial && user.registration.trial.endsAt.getTime() < now;
    const activePackage = (user: typeof users[number]) => {
      const item = packages.find(row => row.userId === user.id)?.entitlement;
      return user.status === "ACTIVE" && !!user.emailVerifiedAt && !!item && item.startsAt.getTime() <= now && item.endsAt.getTime() > now;
    };
    await pick("Adult", user => user.email === fixed[1] && activePackage(user), "Active verified Adult with a current dated package; remaining sessions and roster eligibility must still be confirmed in the app.");
    for (const member of [2, 3, 4]) await pick(`Adult roster ${member}`, user => user.email === `training.a20-module1-weekday-2x-${member}@example.test` && activePackage(user), "Same age/program/preference as Adult for a published class of at least three; verify available reservations before publishing.");
    await pick("Minor", user => user.email === fixed[2] && activePackage(user), "Active verified Minor with a current dated package; elapsed assignments are listed separately.");
    await pick("Pending", user => user.status === "PENDING_APPROVAL" && !!user.emailVerifiedAt && user.registration?.stage === "SUBMITTED" && ["NEW", "FREE_TRIAL_SCHEDULED"].includes(user.registration.status), "Submitted pending applicant for login restriction; run before its Admin decision.");
    await pick("White Trial", user => trialReady(user) && user.registration?.studentType === "NEW_WHITE_BELT", "Elapsed undecided white-belt assessment for approval.", true);
    await pick("Experienced Trial", user => trialReady(user) && user.registration?.studentType === "EXPERIENCED", "Elapsed undecided Experienced assessment for approval.", true);
    await pick("Rejected Trial", trialReady, "Separate elapsed assessment for ordinary rejection.", true);
    await pick("No-show Trial", trialReady, "Separate elapsed assessment for Did not attend and same-email reapplication.", true);
    await pick("No-show with comments", trialReady, "Separate elapsed assessment for the optional-comment variation.", true);
    for (const [alias, email] of [["Repeat", fixed[3]], ["Module 2", fixed[4]], ["Experienced Renewal", fixed[5]]] as const) {
      const scenario = alias === "Repeat" ? "repeat-module1" : alias === "Module 2" ? "start-module2" : "experienced";
      const fresh = users.find(user => new RegExp(`^walkthrough[.]renewal-${scenario}-[0-9a-f]{8}@example[.]test$`).test(user.email) &&
        user.status === "ACTIVE" && !!user.emailVerifiedAt && packages.some(row => row.userId === user.id && row.entitlement.endsAt.getTime() < now) &&
        (alias !== "Module 2" || progress.some(row => row.userId === user.id && row.module === 1 && row.state === "COMPLETED")));
      await pick(alias, user => user.email === (fresh?.email ?? email) && user.status === "ACTIVE" && !!user.emailVerifiedAt,
        "Known renewal fixture. Inspect the package/module/pending-claim state in candidates; an already consumed renewal is not a fresh offer.");
      const row = accounts.find(item => item.alias === alias);
      const user = users.find(item => item.email === row?.email);
      const current = packages.find(item => item.userId === user?.id)?.entitlement;
      if (row && fresh && row.readiness === "PRECONDITIONS_FOUND") {
        row.reason = "Separate walkthrough account with an expired package. Verify the server offer and pending-claim state before starting renewal.";
      }
      if (row && current && current.cycleNumber > 0 && current.endsAt.getTime() > now) {
        row.readiness = "HISTORY_ONLY";
        row.reason = "This fixture has already renewed and its current package is active. Preserve its history; stage a separate fresh renewal fixture for a new offer.";
      }
    }
    await pick("Cutoff", user => user.status === "ACTIVE" && user.registration?.status === "APPROVED" && !!user.registration.approvedAt && user.registration.approvedAt.getTime() + 8 * 86_400_000 < now && !packages.some(row => row.userId === user.id), "Retained approved synthetic applicant more than eight days after approval, without an enrolled package; confirm its server-calculated cutoff in the app.");
    await pick("Elapsed Attendance", user => user.status === "ACTIVE" && !!user.emailVerifiedAt && assignments.filter(row => row.studentId === user.id && row.session.state === "PUBLISHED" && row.session.endsAt.getTime() < now).length >= 2,
      "Two elapsed published assignments on this exact account; use listed session IDs instead of waiting for a new future class.");
    await pick("Credit Renewal", user => user.status === "ACTIVE" && credits.some(row => row.studentId === user.id && row.state === "AVAILABLE") && !!packages.find(row => row.userId === user.id && row.entitlement.endsAt.getTime() < now),
      "Available medical-credit projection plus an expired current package on the same account; final redemption eligibility is server-checked.");
    await pick("Medical Credit Source", user => /^walkthrough\.medical-credit-[0-9a-f]{8}@example\.test$/.test(user.email) && user.status === "ACTIVE" &&
      !!user.emailVerifiedAt && packages.some(row => row.userId === user.id && row.entitlement.endsAt.getTime() < now) &&
      assignments.some(row => row.studentId === user.id && row.session.state === "PUBLISHED" && row.session.endsAt.getTime() < now),
      "Separate expired-package account with an elapsed class. Record Absent, submit an explanation and approve medical eligibility before using Credit Renewal; no credit is implied by this source alias.");
    await pick("Module 3", user => user.status === "ACTIVE" && user.registration?.studentType === "NEW_WHITE_BELT" && !promotions.some(row => row.userId === user.id) && [1, 2].every(module => progress.some(row => row.userId === user.id && row.module === module && row.state === "COMPLETED")),
      "Both white-belt modules are recorded complete; verify the current evaluation/promotion stage in Training before staging its next action.");
    return { inspectedAt: new Date().toISOString(), missingMigrations: [], accounts, candidates: users.map(candidate),
      prerequisites: { activeCoaches: coaches, activeAreas: areas, futureOpenTrialSlots: slots,
        coachRecords: coachRecords.map(row => ({ ...row, heldClasses: heldClasses.find(item => item.coachId === row.id)?._count ?? 0 })),
        requestedAcademyCoachName: "Coach John",
        passwordSource: "Private apps/api/.env.seed SEED_PASSWORD; no password or hash is written to this report.",
        boundary: "Preconditions are observations, not a replacement for server eligibility. No accounts, sessions, documents or schedules were changed." } };
  }, { timeout: 30_000, maxWait: 5_000 });
  const directory = new URL("../../../output/private-walkthrough-fixtures/", import.meta.url);
  mkdirSync(directory, { recursive: true });
  writeFileSync(new URL("roster.json", directory), JSON.stringify(report, null, 2));
  console.log("Read-only development inventory complete. Database unchanged.");
  if (report.missingMigrations.length) console.log(`Apply reviewed development migrations before fixture inspection: ${report.missingMigrations.join(", ")}`);
  else console.table(report.accounts);
  console.log("Private report: output/private-walkthrough-fixtures/roster.json. Share the alias/readiness table and missing prerequisites, not private environment files.");
} catch {
  console.error(`Walkthrough inspection refused at ${stage}. No database changes. Check the private development target/configuration; never switch this command to production or the disposable test database.`);
  process.exitCode = 1;
} finally { await db?.$disconnect(); }
