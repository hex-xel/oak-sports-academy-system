import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { hashPassword } from "../src/modules/auth/password.service.js";
import { registrationDevelopmentUrl } from "./helpers/registration-development-target.js";

// Offline authoring: reuse the reviewed renewal history template in a separate fixture registry.
try {
  if (process.env.NODE_ENV === "production" || process.argv.length !== 2) throw new Error();
  for (const name of [".env", ".env.seed"]) {
    const path = new URL(`../${name}`, import.meta.url);
    if (existsSync(path)) loadEnvFile(path);
  }
  if (process.env.NODE_ENV !== "development" || process.env.SEED_CONFIRM !== "DEVELOPMENT_FIXTURES_ONLY") throw new Error();
  registrationDevelopmentUrl(process.env.DIRECT_URL, "postgres");
  const password = process.env.SEED_PASSWORD;
  const adminId = process.env.TRAINING_FIXTURE_ADMIN_ID;
  if (!password || password.length < 12 || password.length > 128 || !adminId || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(adminId)) throw new Error();
  const directory = new URL("../../../output/private-walkthrough-fixtures/", import.meta.url);
  const target = new URL("seed-renewal-fixtures.sql", directory);
  if (existsSync(target)) throw new Error();
  const report = JSON.parse(readFileSync(new URL("roster.json", directory), "utf8")) as {
    inspectedAt: string; missingMigrations: string[];
    accounts: Array<{ alias: string; email: string | null; readiness: string }>;
  };
  const age = Date.now() - Date.parse(report.inspectedAt);
  if (!Number.isFinite(age) || age < 0 || age > 86_400_000 || report.missingMigrations.length) throw new Error();
  const aliases = ["Repeat", "Module 2", "Experienced Renewal"];
  if (!aliases.every(alias => report.accounts.some(row => row.alias === alias &&
    ["HISTORY_ONLY", "NEEDS_FIXTURE", "PASSWORD_NOT_CONFIRMED"].includes(row.readiness)))) throw new Error();
  const batch = randomUUID().slice(0, 8);
  const students = [];
  for (const scenario of ["repeat-module1", "start-module2", "experienced"]) {
    students.push({ id: randomUUID(), applicationId: randomUUID(), profileId: randomUUID(),
      checkoutId: randomUUID(), paymentId: randomUUID(), enrollmentId: randomUUID(), entitlementId: randomUUID(),
      progressId: randomUUID(), progressOperationId: randomUUID(), revisionId: randomUUID(), scenario,
      email: `walkthrough.renewal-${scenario}-${batch}@example.test`, displayName: `DEMO Walkthrough ${scenario}`,
      passwordHash: await hashPassword(password) });
  }
  let template = readFileSync(new URL("sql/renewal-fixtures.seed.sql", import.meta.url), "utf8");
  // Fail closed if the original template changes; do not silently loosen its identity check.
  const original = "r.email<>'renewal.'||r.scenario||'@example.test'";
  if (template.split(original).length !== 2 || template.split("__PRIVATE_RENEWAL_FIXTURE_JSON__").length !== 2) throw new Error();
  template = template.replaceAll("oak_renewal_fixtures", "oak_walkthrough_renewal_fixtures")
    .replaceAll("renewal-demo-v1", "walkthrough-renewal-v1")
    // SQL's $' sequence must remain literal, rather than JavaScript's replacement suffix token.
    .replace(original, () => "r.email!~('^walkthrough[.]renewal-'||r.scenario||'-[0-9a-f]{8}@example[.]test$')");
  const payload = JSON.stringify({ format: 1, adminId, students });
  mkdirSync(directory, { recursive: true });
  writeFileSync(target, template.replace("__PRIVATE_RENEWAL_FIXTURE_JSON__", () => payload.replaceAll("'", "''")), { flag: "wx" });
  console.table(students.map(({ scenario, email }) => ({ scenario, email })));
  console.log("Offline walkthrough renewal SQL prepared: output/private-walkthrough-fixtures/seed-renewal-fixtures.sql. Database unchanged. Keep private; apply only to the confirmed development project. Reuse this file; do not regenerate it to reset accounts.");
} catch {
  console.error("Walkthrough renewal generation refused. Check fresh inspection, private development settings/Admin UUID and existing output. No database connection opened; do not share generated SQL or hashes.");
  process.exitCode = 1;
}
