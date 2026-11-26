import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { verifyPassword } from "../src/modules/auth/password.service.js";

// Fixed disposable endpoint; never accept an environment-provided database.
const client = new PrismaClient({ datasources: { db: {
  url: "postgresql://postgres:oak_test_only_admin@127.0.0.1:55432/oak_auth_test?connection_limit=1",
} }, log: [], errorFormat: "minimal" });
const args = process.argv.slice(2);
const apply = args[0] === "--apply";
const expected = args[1];
const inventory = new Map<string, number>([
  ["users", 3], ["sessions", 4], ["audit_logs", 2], ["sign_in_attempts", 1],
  ["registration_applications", 1], ["trial_assessments", 1], ["email_deliveries", 1],
  ["registration_trial_choices", 1], ["trial_slots", 1],
]);
let stage = "arguments";
try {
  if (args.length && (!apply || args.length !== 2 || !expected || !/^[a-f0-9]{64}$/.test(expected))) throw new Error();
  const result = await client.$transaction(async tx => {
    if (!apply) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL lock_timeout='3s'`;
    stage = "disposable marker";
    const [identity] = await tx.$queryRaw<Array<{ db: string; role: string; marker: string }>>`
      SELECT current_database() AS db,current_user AS role,name AS marker FROM oak_test_control.marker`;
    if (identity?.db !== "oak_auth_test" || identity.role !== "postgres" || identity.marker !== "oak_auth_test_v1") throw new Error();
    const tables = await tx.$queryRaw<Array<{ name: string }>>`
      SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN('r','p') AND c.relname<>'_prisma_migrations' ORDER BY c.relname`;
    const snapshot: Record<string, unknown[]> = {};
    for (const { name } of tables) {
      const table = Prisma.raw(`public."${name.replaceAll('"', '""')}"`);
      if (apply) await tx.$executeRaw(Prisma.sql`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      stage = `inventory ${name}`;
      const rows = await tx.$queryRaw<Array<{ row: unknown }>>(Prisma.sql`
        SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`);
      if (rows.length !== (inventory.get(name) ?? 0)) throw new Error();
      snapshot[name] = rows.map(row => row.row);
    }
    stage = "synthetic identities and ownership";
    const users = await tx.user.findMany();
    const roles = new Map([["Synthetic Alice", "STUDENT"], ["Synthetic Bob", "STUDENT"], ["Synthetic Administrator", "ADMIN"]]);
    if (new Set(users.map(user => user.displayName)).size !== 3 || users.some(user =>
      roles.get(user.displayName ?? "") !== user.role || user.email !== `${user.id}@example.test` ||
      user.status !== "ACTIVE" || !user.emailVerifiedAt)) throw new Error();
    for (const user of users) if (!await verifyPassword("synthetic-fixture-password-only", user.passwordHash)) throw new Error();
    const alice = users.find(user => user.displayName === "Synthetic Alice")!;
    const admin = users.find(user => user.role === "ADMIN")!;
    const ids = users.map(user => user.id);
    const sessions = await tx.session.findMany();
    const attempts = await tx.signInAttempt.findMany();
    if (sessions.some(row => !ids.includes(row.userId)) || attempts.some(row => row.email !== alice.email)) throw new Error();
    const app = await tx.registrationApplication.findFirstOrThrow();
    const trial = await tx.trialAssessment.findFirstOrThrow();
    const choice = await tx.registrationTrialChoice.findFirstOrThrow();
    const slot = await tx.trialSlot.findFirstOrThrow();
    const delivery = await tx.emailDelivery.findFirstOrThrow();
    const audits = await tx.auditLog.findMany();
    if (app.userId !== alice.id || app.currentUserId !== alice.id || app.stage !== "SUBMITTED" ||
      app.status !== "FREE_TRIAL_SCHEDULED" || app.version !== 2 || app.submissionHash !== "f".repeat(64) ||
      trial.applicationId !== app.id || trial.scheduledBy !== admin.id || trial.capacity !== 10 ||
      choice.applicationId !== app.id || choice.slotId !== slot.id || slot.capacity !== 10 || slot.version !== 1 ||
      choice.selectedVersion !== 1 || choice.selectedStart.getTime() !== slot.startsAt.getTime() ||
      choice.selectedEnd.getTime() !== slot.endsAt.getTime() || trial.startsAt.getTime() !== slot.startsAt.getTime() ||
      trial.endsAt.getTime() !== slot.endsAt.getTime() || delivery.applicationId !== app.id ||
      delivery.kind !== "TRIAL" || delivery.state !== "PENDING" ||
      audits.some(row => row.userId !== admin.id || row.targetId !== app.id || row.action !== "TRIAL_SCHEDULED")) throw new Error();
    const fingerprint = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    if (!apply) return fingerprint;
    stage = "reviewed fingerprint";
    if (fingerprint !== expected) throw new Error();
    // Delete exact reviewed children before their parents; constraints stay enabled.
    await tx.auditLog.deleteMany({ where: { id: { in: audits.map(row => row.id) } } });
    await tx.emailDelivery.delete({ where: { id: delivery.id } });
    await tx.trialAssessment.delete({ where: { id: trial.id } });
    await tx.registrationTrialChoice.delete({ where: { applicationId: app.id } });
    await tx.registrationApplication.delete({ where: { id: app.id } });
    await tx.trialSlot.delete({ where: { id: slot.id } });
    await tx.signInAttempt.deleteMany({ where: { id: { in: attempts.map(row => row.id) } } });
    await tx.session.deleteMany({ where: { id: { in: sessions.map(row => row.id) } } });
    await tx.user.deleteMany({ where: { id: { in: ids } } });
    return fingerprint;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 });
  console.log(apply ? "Reviewed trial fixture removed from disposable database. Migration history unchanged."
    : `Read-only fixture review passed. Nothing deleted.\nFingerprint: ${result}`);
} catch {
  console.error(`Trial fixture recovery refused at ${stage}. No changes committed.`);
  process.exitCode = 1;
} finally { await client.$disconnect(); }
