import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { hashPassword } from "../src/modules/auth/password.service.js";
import { registrationDevelopmentUrl } from "./helpers/registration-development-target.js";

// Offline only: independent, insert-only medical-source batch; no existing account reset or DB connection.
try {
  if (process.env.NODE_ENV === "production" || process.argv.length !== 2) throw new Error();
  for (const name of [".env", ".env.seed"]) {
    const path = new URL(`../${name}`, import.meta.url); if (existsSync(path)) loadEnvFile(path);
  }
  if (process.env.NODE_ENV !== "development" || process.env.SEED_CONFIRM !== "DEVELOPMENT_FIXTURES_ONLY") throw new Error();
  registrationDevelopmentUrl(process.env.DIRECT_URL, "postgres");
  const password = process.env.SEED_PASSWORD, adminId = process.env.TRAINING_FIXTURE_ADMIN_ID;
  if (!password || password.length < 12 || password.length > 128 || !adminId || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(adminId)) throw new Error();
  const directory = new URL("../../../output/private-walkthrough-fixtures/", import.meta.url);
  const target = new URL("seed-medical-source.sql", directory);
  if (existsSync(target)) throw new Error();
  const report = JSON.parse(readFileSync(new URL("roster.json", directory), "utf8")) as {
    inspectedAt: string; missingMigrations: string[]; accounts: Array<{ alias: string; readiness: string }>;
  };
  const age = Date.now() - Date.parse(report.inspectedAt);
  if (!Number.isFinite(age) || age < 0 || age > 86_400_000 || report.missingMigrations.length ||
    !report.accounts.some(row => row.alias === "Credit Renewal" && row.readiness === "NEEDS_FIXTURE")) throw new Error();
  const batch = randomUUID().slice(0, 8), sessionId = randomUUID();
  const students = [];
  for (const role of ["credit", "roster-2", "roster-3"]) students.push({
    id: randomUUID(), applicationId: randomUUID(), profileId: randomUUID(), checkoutId: randomUUID(), paymentId: randomUUID(),
    enrollmentId: randomUUID(), entitlementId: randomUUID(), progressId: randomUUID(), progressOperationId: randomUUID(),
    revisionId: randomUUID(), assignmentId: randomUUID(), scenario: "repeat-module1", role,
    email: `walkthrough.medical-${role}-${batch}@example.test`, displayName: `DEMO Medical ${role}`,
    passwordHash: await hashPassword(password),
  });
  let template = readFileSync(new URL("sql/renewal-fixtures.seed.sql", import.meta.url), "utf8");
  const emailCheck = "r.email<>'renewal.'||r.scenario||'@example.test'";
  const registryInsert = " INSERT INTO oak_renewal_fixtures.batches(name,definition)";
  if (template.split(emailCheck).length !== 2 || template.split(registryInsert).length !== 2 ||
    template.split("__PRIVATE_RENEWAL_FIXTURE_JSON__").length !== 2) throw new Error();
  template = template.replace(emailCheck, () => "r.scenario<>'repeat-module1' OR r.email!~'^walkthrough[.]medical-(credit|roster-2|roster-3)-[0-9a-f]{8}@example[.]test$'")
    .replace(registryInsert, () => `${readFileSync(new URL("sql/walkthrough-medical-source.sql", import.meta.url), "utf8")}\n${registryInsert}`)
    .replaceAll("oak_renewal_fixtures", "oak_walkthrough_medical_fixtures")
    .replaceAll("renewal-demo-v1", "walkthrough-medical-v1")
    .replace("SELECT pg_advisory_xact_lock(00720261115::bigint);", "SELECT pg_advisory_xact_lock(hashtextextended('oak.scheduling.write',0));")
    .replaceAll("Expired first package; ready to test renewal", "Expired package and elapsed class; record absence and medical review before credit renewal");
  const payload = JSON.stringify({ format: 1, adminId, sessionId, students });
  const sql = template.replace("__PRIVATE_RENEWAL_FIXTURE_JSON__", () => payload.replaceAll("'", "''"));
  if ((sql.match(/COMMIT;/g) ?? []).length !== 1 || (sql.match(/END \$seed\$;/g) ?? []).length !== 1) throw new Error();
  mkdirSync(directory, { recursive: true }); writeFileSync(target, sql, { flag: "wx" });
  console.table(students.map(({ role, email }) => ({ role, email })));
  console.log(`Elapsed class ID: ${sessionId}`);
  console.log("Offline medical source SQL prepared: output/private-walkthrough-fixtures/seed-medical-source.sql. Database unchanged. Apply only to the confirmed development project; retain this private file and its manifest.");
} catch {
  console.error("Medical source generation refused. Check fresh report, private seed/Admin configuration or existing output. No database connection opened. Never share generated SQL/hashes or reset old accounts.");
  process.exitCode = 1;
}
