import { createHash } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import { verifyPassword } from "../src/modules/auth/password.service.js";

// Owner-invoked recovery only. No .env, target override, reset, wildcard or migration repair.
const args = process.argv.slice(2); const apply = args[0] === "--apply";
const expected = args[1];
const client = new PrismaClient({ datasources: { db: {
  url: "postgresql://postgres:oak_test_only_admin@127.0.0.1:55432/oak_auth_test?connection_limit=1",
} }, log: [], errorFormat: "minimal" });
let stage = "arguments";
try {
  if (args.length && (!apply || args.length !== 2 || !expected || !/^[0-9a-f]{64}$/.test(expected))) throw new Error();
  const review = await client.$transaction(async tx => {
    if (!apply) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    await tx.$executeRaw`SET LOCAL lock_timeout='3s'`;
    stage = "fixed disposable identity";
    const identities = await tx.$queryRaw<Array<{ db: string; role: string; marker: string }>>`
      SELECT current_database() AS db,current_user AS role,name AS marker FROM oak_test_control.marker`;
    if (identities.length !== 1 || identities[0]?.db !== "oak_auth_test" || identities[0]?.role !== "postgres" || identities[0]?.marker !== "oak_auth_test_v1") throw new Error();
    if (apply) {
      stage = "exclusive authentication locks";
      await tx.$executeRaw`LOCK TABLE public.users,public.sessions,public.sign_in_attempts IN ACCESS EXCLUSIVE MODE`;
    }
    stage = "empty non-authentication tables";
    const tables = await tx.$queryRaw<Array<{ name: string }>>`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN('r','p') AND c.relname NOT IN('_prisma_migrations','users','sessions','sign_in_attempts') ORDER BY c.relname`;
    for (const { name } of tables) {
      const quoted = Prisma.raw(`public."${name.replaceAll('"', '""')}"`);
      const counts = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`SELECT count(*) AS count FROM ${quoted}`);
      if (counts[0]?.count !== 0n) throw new Error();
    }
    stage = "exact fixture signature";
    const users = await tx.user.findMany({ orderBy: { id: "asc" } });
    const sessions = await tx.session.findMany({ orderBy: { id: "asc" } });
    const attempts = await tx.signInAttempt.findMany({ orderBy: { id: "asc" } });
    if (users.length !== 3 || sessions.length !== 5 || attempts.length !== 2) throw new Error();
    const expectedRoles = new Map([["Synthetic Alice", "STUDENT"], ["Synthetic Bob", "STUDENT"], ["Synthetic Administrator", "ADMIN"]]);
    const names = new Set(users.map(user => user.displayName));
    if (names.size !== 3 || users.some(user => !expectedRoles.has(user.displayName ?? "") || expectedRoles.get(user.displayName ?? "") !== user.role ||
      user.email !== `${user.id}@example.test` || user.status !== "ACTIVE" || !user.emailVerifiedAt || !user.passwordHash)) throw new Error();
    const ids = users.map(user => user.id); const emails = users.map(user => user.email);
    if (sessions.some(session => !ids.includes(session.userId)) || attempts.some(attempt => !emails.includes(attempt.email))) throw new Error();
    if (new Set(users.map(user => user.passwordHash)).size !== 1 || !await verifyPassword("synthetic-fixture-password-only", users[0]!.passwordHash)) throw new Error();
    const fingerprint = createHash("sha256").update(JSON.stringify({ users, sessions, attempts })).digest("hex");
    if (!apply) return { fingerprint, removed: false };
    stage = "reviewed fingerprint";
    if (fingerprint !== expected) throw new Error();
    stage = "exact-row deletion";
    // Explicit snapshot IDs, not synthetic-looking names/suffixes or a broad table reset.
    const removedAttempts = await tx.signInAttempt.deleteMany({ where: { id: { in: attempts.map(row => row.id) } } });
    const removedSessions = await tx.session.deleteMany({ where: { id: { in: sessions.map(row => row.id) } } });
    const removedUsers = await tx.user.deleteMany({ where: { id: { in: ids } } });
    if (removedAttempts.count !== 2 || removedSessions.count !== 5 || removedUsers.count !== 3) throw new Error();
    return { fingerprint, removed: true };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 });
  if (review.removed) console.log("Reviewed local fixture removed: exactly3users,5sessions,2sign-in attempts. No other records, roles or migration history changed.");
  else {
    console.log("Read-only review passed: exact known fixture signatures/password,3users,5owned sessions,2owned sign-in attempts; all other public data tables empty.");
    console.log(`Fingerprint: ${review.fingerprint}`);
    console.log("Nothing deleted. An explicit --apply with this unchanged fingerprint is required for owner-approved removal.");
  }
} catch {
  console.error(`Local fixture recovery refused at ${stage}. No changes committed. Do not reset or broaden the target/record filters.`);
  process.exitCode = 1;
} finally { await client.$disconnect(); }
