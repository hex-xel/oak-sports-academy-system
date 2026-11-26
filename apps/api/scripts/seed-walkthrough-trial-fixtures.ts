import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { loadEnvFile } from "node:process";
import { PrismaClient } from "@prisma/client";
import { hashPassword } from "../src/modules/auth/password.service.js";
import { registrationDevelopmentUrl } from "./helpers/registration-development-target.js";
import { REVIEWED_MIGRATIONS } from "./helpers/migration-manifest.js";

// Owner-run, insert-only state preparation. No sessions, uploads, mail, decisions or resets.
let db: PrismaClient | undefined;
let stage = "explicit development seed configuration";
try {
  if (process.env.NODE_ENV === "production" || process.argv.slice(2).join(" ") !== "--seed-missing-trials") throw new Error();
  for (const name of [".env", ".env.seed"]) {
    const path = new URL(`../${name}`, import.meta.url); if (existsSync(path)) loadEnvFile(path);
  }
  if (process.env.NODE_ENV !== "development" || process.env.SEED_CONFIRM !== "DEVELOPMENT_FIXTURES_ONLY") throw new Error();
  const password = process.env.SEED_PASSWORD;
  if (!password || password.length < 12 || password.length > 128) throw new Error();
  const url = registrationDevelopmentUrl(process.env.DIRECT_URL, "postgres");
  const directory = new URL("../../../output/private-walkthrough-fixtures/", import.meta.url);
  stage = "fresh owner fixture report";
  const report = JSON.parse(readFileSync(new URL("roster.json", directory), "utf8")) as {
    inspectedAt: string; missingMigrations: string[]; accounts: { alias: string; readiness: string }[];
  };
  const inspected = Date.parse(report.inspectedAt);
  if (!Number.isFinite(inspected) || inspected > Date.now() || Date.now() - inspected > 86_400_000 || report.missingMigrations.length) throw new Error();
  const latest = new URL("trial-seed.latest.json", directory);
  if (existsSync(latest)) {
    const previous = JSON.parse(readFileSync(latest, "utf8")) as { createdAt: string };
    if (Date.parse(previous.createdAt) >= inspected) throw new Error();
  }
  const definitions = [
    { alias: "White Trial", label: "white-trial", type: "NEW_WHITE_BELT" as const },
    { alias: "Experienced Trial", label: "experienced-trial", type: "EXPERIENCED" as const },
    { alias: "Rejected Trial", label: "reject-trial", type: "EXPERIENCED" as const },
    { alias: "No-show Trial", label: "no-show", type: "NEW_WHITE_BELT" as const },
    { alias: "No-show with comments", label: "no-show-comments", type: "EXPERIENCED" as const },
    { alias: "Cutoff", label: "cutoff", type: "NEW_WHITE_BELT" as const },
  ].filter(item => report.accounts.some(row => row.alias === item.alias && ["NEEDS_FIXTURE", "PASSWORD_NOT_CONFIRMED"].includes(row.readiness)));
  const prepared: Array<(typeof definitions)[number] & {
    userId: string; applicationId: string; trialId: string; email: string; passwordHash: string;
  }> = [];
  for (const definition of definitions) prepared.push({ ...definition, userId: randomUUID(), applicationId: randomUUID(), trialId: randomUUID(),
    email: `walkthrough.${definition.label}-${randomUUID().slice(0, 8)}@example.test`, passwordHash: await hashPassword(password) });
  db = new PrismaClient({ datasources: { db: { url } }, log: [], errorFormat: "minimal" });
  const created = await db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL lock_timeout='5s'`;
    stage = "confirmed development identity and migrations";
    const [identity] = await tx.$queryRaw<Array<{ db: string; role: string }>>`SELECT current_database() AS db,current_user AS role`;
    if (identity?.db !== "postgres" || identity.role !== "postgres") throw new Error();
    const applied = await tx.$queryRaw<Array<{ migration_name: string }>>`SELECT migration_name FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
    if (REVIEWED_MIGRATIONS.some(name => !applied.some(row => row.migration_name === name))) throw new Error();
    if (!prepared.length) return [];
    stage = "active verified development Admin";
    const admins = await tx.user.findMany({ where: { role: "ADMIN", status: "ACTIVE", emailVerifiedAt: { not: null },
      ...(process.env.TRAINING_FIXTURE_ADMIN_ID ? { id: process.env.TRAINING_FIXTURE_ADMIN_ID } : {}) }, select: { id: true }, take: 2 });
    if (admins.length !== 1) throw new Error();
    const adminId = admins[0]!.id;
    // Coordinate with both trial and class writers while choosing elapsed gaps.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0))`;
    const now = new Date(); const lower = new Date(now.getTime() - 30 * 86_400_000);
    const classes = await tx.groupTrainingSession.findMany({ where: { state: { not: "CANCELLED" }, startsAt: { lt: now }, endsAt: { gt: lower } }, select: { startsAt: true, endsAt: true }, take: 5000 });
    const trials = await tx.trialAssessment.findMany({ where: { startsAt: { lt: now }, endsAt: { gt: lower } }, select: { startsAt: true, endsAt: true }, take: 5000 });
    const slots = await tx.trialSlot.findMany({ where: { startsAt: { lt: now }, endsAt: { gt: lower } }, select: { startsAt: true, endsAt: true }, take: 5000 });
    if ([classes, trials, slots].some(rows => rows.length === 5000)) throw new Error();
    const busy = [...classes, ...trials, ...slots];
    const findElapsed = (old: boolean) => {
      for (let days = old ? 12 : 1; days <= (old ? 26 : 10); days++) {
        const date = new Date(now.getTime() + 8 * 3_600_000 - days * 86_400_000).toISOString().slice(0, 10);
        for (const hour of [9, 11, 13, 15, 17]) {
          const startsAt = new Date(`${date}T${String(hour).padStart(2, "0")}:00:00+08:00`);
          const endsAt = new Date(startsAt.getTime() + 90 * 60_000);
          if (endsAt < now && !busy.some(row => row.startsAt < endsAt && startsAt < row.endsAt)) return { startsAt, endsAt };
        }
      }
      throw new Error("No elapsed fixture interval.");
    };
    stage = "insert-only synthetic trial batch";
    const elapsed = prepared.some(item => item.alias !== "Cutoff") ? findElapsed(false) : null;
    const cutoff = prepared.some(item => item.alias === "Cutoff") ? findElapsed(true) : null;
    const result = [];
    for (const item of prepared) {
      const expired = item.alias === "Cutoff";
      const interval = expired ? cutoff : elapsed;
      if (!interval) throw new Error();
      const submittedAt = new Date(interval.startsAt.getTime() - 86_400_000);
      const approvedAt = expired ? new Date(interval.endsAt.getTime() + 60_000) : null;
      await tx.user.create({ data: { id: item.userId, email: item.email, passwordHash: item.passwordHash,
        displayName: `DEMO Walkthrough ${item.alias}`, role: "STUDENT", status: expired ? "ACTIVE" : "PENDING_APPROVAL", emailVerifiedAt: submittedAt } });
      await tx.registrationApplication.create({ data: { id: item.applicationId, userId: item.userId, studentType: item.type,
        workflowVersion: 1, stage: "SUBMITTED", status: expired ? "APPROVED" : "FREE_TRIAL_SCHEDULED",
        submittedAt, approvedAt, startOperationId: randomUUID(), submitOperationId: randomUUID(), submissionHash: "d".repeat(64) } });
      await tx.studentProfile.create({ data: { applicationId: item.applicationId, firstName: "DEMO", surname: `Walkthrough ${item.alias}`,
        gender: "female", dateOfBirth: new Date("2000-01-01"), ageAtSubmission: submittedAt.getUTCFullYear() - 2000,
        mobile: "9000000000", houseAndLot: "Synthetic fixture", barangay: "Synthetic", municipality: "Synthetic", province: "Synthetic", validIdType: "school-id" } });
      await tx.trialAssessment.create({ data: { id: item.trialId, applicationId: item.applicationId, operationId: randomUUID(),
        ...interval, capacity: 10, scheduledBy: adminId, ...(expired ? { completedAt: approvedAt, decidedBy: adminId, decisionOperationId: randomUUID() } : {}) } });
      result.push({ alias: item.alias, email: item.email, userId: item.userId, applicationId: item.applicationId,
        trialId: item.trialId, startsAt: interval.startsAt, endsAt: interval.endsAt });
    }
    return result;
  }, { isolationLevel: "ReadCommitted", timeout: 30_000, maxWait: 5000 });
  const manifest = { createdAt: new Date().toISOString(), accounts: created, passwordSource: "Existing private SEED_PASSWORD; never printed or written here.",
    boundary: "Synthetic legacy assessment fixtures only. No document uploads, OTP, email or actual registration acceptance is claimed." };
  mkdirSync(directory, { recursive: true });
  writeFileSync(new URL(`trial-seed-${randomUUID()}.json`, directory), JSON.stringify(manifest, null, 2));
  writeFileSync(latest, JSON.stringify(manifest, null, 2));
  console.table(created.map(({ alias, email }) => ({ alias, email })));
  console.log(`Created ${created.length} synthetic trial/cutoff accounts. Existing accounts and history unchanged. Rerun the read-only inspector before another seed.`);
} catch {
  console.error(`Walkthrough trial seed refused at ${stage}. Database transaction did not commit unless the failure occurred while writing the private manifest. Do not reset existing fixtures; rerun inspection before retrying.`);
  process.exitCode = 1;
} finally { await db?.$disconnect(); }
