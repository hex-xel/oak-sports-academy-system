import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { REVIEWED_MIGRATIONS } from "./helpers/migration-manifest.js";
import { validateEnrollmentHistory, type MigrationHistoryRow } from "./helpers/enrollment-migration-history.js";
import { checkRenewalMigrationHistory } from "./helpers/renewal-security.js";

// Owner-invoked setup only. Fixed loopback URLs cannot inherit a cloud/development target.
const require = createRequire(import.meta.url);
const schema = fileURLToPath(new URL("../prisma/schema.prisma", import.meta.url));
// Verify the existing disposable marker before applying even additive migrations.
// Never read development .env to select a target or create/reset an unmarked database.
const preflight = new PrismaClient({ datasources: { db: {
  url: "postgresql://postgres:oak_test_only_admin@127.0.0.1:55432/oak_auth_test",
} }, log: [], errorFormat: "minimal" });
let stage = "local connection and disposable marker";
try {
  const rows = await preflight.$queryRaw<Array<{ db: string; role: string; name: string }>>`
    SELECT current_database() AS db, current_user AS role, name FROM oak_test_control.marker`;
  if (rows.length !== 1 || rows[0]?.db !== "oak_auth_test" || rows[0]?.role !== "postgres" ||
    rows[0]?.name !== "oak_auth_test_v1") throw new Error("Invalid disposable database marker.");
  stage = "migration directory allowlist";
  const local = readdirSync(new URL("../prisma/migrations/", import.meta.url), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  if (JSON.stringify(local) !== JSON.stringify(REVIEWED_MIGRATIONS)) throw new Error("Unreviewed local migration directory.");
  stage = "local migration history";
  const exists = await preflight.$queryRaw<Array<{ present: boolean }>>`SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS present`;
  const history = exists[0]?.present ? await preflight.$queryRaw<MigrationHistoryRow[]>`SELECT migration_name,checksum,finished_at,rolled_back_at,applied_steps_count FROM public._prisma_migrations ORDER BY migration_name` : [];
  if (history.length >= 7) {
    const checksum = createHash("sha256").update(readFileSync(new URL("../prisma/migrations/20261109090200_student_enrollment/migration.sql", import.meta.url))).digest("hex");
    const recoveryChecksum = createHash("sha256").update(readFileSync(new URL(
      "../prisma/migrations/20261118090200_student_password_recovery/migration.sql", import.meta.url))).digest("hex");
    validateEnrollmentHistory(history, REVIEWED_MIGRATIONS, checksum, false, recoveryChecksum);
  } else {
    // Preserve fresh T031 bootstrap, but only an exact successful initial prefix.
    if (history.some(row => !row.finished_at || row.rolled_back_at) || JSON.stringify(history.map(row => row.migration_name)) !== JSON.stringify(REVIEWED_MIGRATIONS.slice(0, history.length))) throw new Error("Unreviewed initial local history.");
    if (!history.length) {
      const tables = await preflight.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) AS count FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind IN('r','p') AND relname<>'_prisma_migrations'`;
      if (tables[0]?.count !== 0n) throw new Error("Unowned initial public schema.");
    }
  }
  stage = "renewal migration history";
  checkRenewalMigrationHistory(history);
  stage = "local Supabase role compatibility";
  // Recovery migrations revoke access from these provider roles. Local PostgreSQL
  // needs their names even though tests never authenticate as them.
  await preflight.$executeRawUnsafe(`
    DO $roles$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN;
      END IF;
    END
    $roles$;
  `);
} catch {
  console.error(`Disposable database preflight failed at ${stage}; migration refused.`);
  process.exitCode = 1;
} finally { await preflight.$disconnect(); }
if (process.exitCode) process.exit(process.exitCode);
const result = spawnSync(process.execPath, [require.resolve("prisma/build/index.js"),
  "migrate", "deploy", "--schema", schema], {
  stdio: "inherit",
  env: { ...process.env,
    DATABASE_URL: "postgresql://postgres:oak_test_only_admin@127.0.0.1:55432/oak_auth_test",
    DIRECT_URL: "postgresql://postgres:oak_test_only_admin@127.0.0.1:55432/oak_auth_test",
  },
});
if (result.error || result.status !== 0) {
  console.error("Local test migration failed. Do not change the target to a shared database.");
  process.exitCode = 1;
}
