import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { hashPassword } from "../src/modules/auth/password.service.js";
import { registrationDevelopmentUrl } from "./helpers/registration-development-target.js";

// Offline authoring only: no Prisma client, SQL execution, provider or network calls.
try {
  if (process.env.NODE_ENV === "production") throw new Error();
  for (const name of [".env", ".env.seed"]) {
    const path = fileURLToPath(new URL(`../${name}`, import.meta.url));
    if (existsSync(path)) loadEnvFile(path);
  }
  if (process.env.NODE_ENV !== "development" || process.env.SEED_CONFIRM !== "DEVELOPMENT_FIXTURES_ONLY") throw new Error();
  registrationDevelopmentUrl(process.env.DIRECT_URL, "postgres");
  const password = process.env.SEED_PASSWORD;
  const adminId = process.env.TRAINING_FIXTURE_ADMIN_ID;
  if (!password || password.length < 12 || password.length > 128 ||
    !adminId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(adminId)) throw new Error();
  const directory = new URL("../../../output/private-training-fixtures/", import.meta.url);
  mkdirSync(directory, { recursive: true });
  const target = new URL("seed-training-fixtures.sql", directory);
  // Reuse the generated SQL between runs. New salts/IDs would invalidate the ownership manifest.
  if (existsSync(target)) throw new Error();
  const students = [];
  for (const age of [4, 8, 13, 20]) for (const program of [null, "kyorugi", "poomsae", "mixed"])
    for (const availability of ["weekday", "weekend"]) for (const frequency of [2, 3]) for (let member = 1; member <= 4; member++) {
      const code = program === null ? "MODULE_1_GROUP" : "EXPERIENCED_GROUP_NO_UNIFORM";
      const label = `a${age}-${program ?? "module1"}-${availability}-${frequency}x-${member}`;
      students.push({ id: randomUUID(), applicationId: randomUUID(), checkoutId: randomUUID(), paymentId: randomUUID(),
        enrollmentId: randomUUID(), entitlementId: randomUUID(), age, program, availability, frequency, code,
        email: `training.${label}@example.test`, displayName: `DEMO ${label}`, passwordHash: await hashPassword(password) });
    }
  const payload = JSON.stringify({ format: 1, adminId, students });
  const template = readFileSync(new URL("sql/training-fixtures.seed.sql", import.meta.url), "utf8");
  writeFileSync(target, template.replace("__PRIVATE_FIXTURE_JSON__", () => payload.replaceAll("'", "''")), { flag: "wx" });
  console.log("Offline SQL prepared: output/private-training-fixtures/seed-training-fixtures.sql (256 synthetic Students). Database unchanged. Keep this file private; follow docs/development-training-fixtures.md.");
} catch {
  console.error("Fixture SQL generation refused. Check private development seed settings, Admin UUID, and whether generated SQL already exists. No database connection was opened; do not share credentials or hashes.");
  process.exitCode = 1;
}
