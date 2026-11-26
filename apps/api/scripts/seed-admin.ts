import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import { parseSeedSettings } from "../src/modules/auth/development-seed.js";
import { hashPassword } from "../src/modules/auth/password.service.js";

/** Reserved synthetic Administrator identity; never real participant or staff data. */
export const SEED_ADMIN_ACCOUNT = Object.freeze({
  id: "00000000-0032-4000-8000-000000000010",
  email: "admin@example.test",
  role: "ADMIN" as const,
  status: "ACTIVE" as const,
  displayName: "Development seed: administrator",
  verified: true as const,
});

/**
 * Owner-run guarded insert-only synthetic Admin seed script.
 * 
 * Guarantees:
 * - Requires NODE_ENV=development and SEED_CONFIRM=DEVELOPMENT_FIXTURES_ONLY.
 * - Requires a private 12–128 character SEED_PASSWORD.
 * - Uses privileged DIRECT_URL for insertion only; never touches runtime.
 * - Idempotent: if reserved Admin exists, preserves it without changing password.
 * - Never promotes a Student account or overwrites existing accounts.
 */
let client: PrismaClient | undefined;
try {
  if (process.env.NODE_ENV === "production") throw new Error("Production seed refused.");
  for (const name of [".env", ".env.seed"]) {
    const path = fileURLToPath(new URL(`../${name}`, import.meta.url));
    if (existsSync(path)) loadEnvFile(path);
  }
  const settings = parseSeedSettings(process.env);
  client = new PrismaClient({ datasources: { db: { url: settings.databaseUrl } }, log: [], errorFormat: "minimal" });

  const existing = await client.user.findFirst({
    where: { OR: [{ id: SEED_ADMIN_ACCOUNT.id }, { email: SEED_ADMIN_ACCOUNT.email }] },
    select: { id: true, email: true, role: true },
  });

  if (existing) {
    if (existing.id !== SEED_ADMIN_ACCOUNT.id || existing.email !== SEED_ADMIN_ACCOUNT.email || existing.role !== "ADMIN") {
      throw new Error("Seed collision: reserved Admin identity conflict.");
    }
    console.log("Admin seed complete: 0 created, 1 already present. Account unchanged.");
  } else {
    const passwordHash = await hashPassword(settings.password);
    await client.user.create({
      data: {
        id: SEED_ADMIN_ACCOUNT.id,
        email: SEED_ADMIN_ACCOUNT.email,
        role: SEED_ADMIN_ACCOUNT.role,
        displayName: SEED_ADMIN_ACCOUNT.displayName,
        passwordHash,
        status: SEED_ADMIN_ACCOUNT.status,
        emailVerifiedAt: new Date(),
      },
    });
    console.log("Admin seed complete: 1 created (admin@example.test).");
  }
} catch (error) {
  const safeMessage = error instanceof Error && error.message.includes("Seed")
    ? error.message
    : "Admin seed failed or was refused. Check private seed settings and reserved-account collisions.";
  console.error(safeMessage);
  process.exitCode = 1;
} finally {
  await client?.$disconnect();
}
