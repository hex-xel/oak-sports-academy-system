import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REVIEWED_MIGRATIONS } from "../../scripts/helpers/migration-manifest.js";
import { checkRenewalMigrationHistory, RENEWAL_MIGRATIONS } from "../../scripts/helpers/renewal-security.js";
import { validateEnrollmentHistory, type MigrationHistoryRow } from "../../scripts/helpers/enrollment-migration-history.js";

const complete = (migration_name: string): MigrationHistoryRow => ({ migration_name,
  checksum: createHash("sha256").update(readFileSync(new URL(`../../prisma/migrations/${migration_name}/migration.sql`, import.meta.url))).digest("hex"),
  finished_at: new Date("2026-11-14T00:00:00.000Z"), rolled_back_at: null, applied_steps_count: 1 });

describe("reviewed renewal migration checkpoint", () => {
  it("matches the complete sorted directory allowlist and accepts exact successful Feature007 bytes", () => {
    const local = readdirSync(new URL("../../prisma/migrations/", import.meta.url), { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    expect(local).toEqual([...REVIEWED_MIGRATIONS]);
    expect(() => checkRenewalMigrationHistory(RENEWAL_MIGRATIONS.map(complete))).not.toThrow();
    expect(() => checkRenewalMigrationHistory([])).not.toThrow();
  });
  it.each([{ checksum: "0".repeat(64) }, { finished_at: null }, { rolled_back_at: new Date() }, { applied_steps_count: 0 }])("refuses changed/failed renewal metadata %#", patch => {
    expect(() => checkRenewalMigrationHistory([{ ...complete(RENEWAL_MIGRATIONS[0]), ...patch }])).toThrow("requires owner review");
  });
  it("refuses duplicate Feature007 rows and never reuses the historical Student recovery exception", () => {
    const row = complete(RENEWAL_MIGRATIONS[0]);
    expect(() => checkRenewalMigrationHistory([row, row])).toThrow();
    const prefix = REVIEWED_MIGRATIONS.slice(0, REVIEWED_MIGRATIONS.indexOf(RENEWAL_MIGRATIONS[0])).map(complete);
    const failed = { ...row, finished_at: null, applied_steps_count: 0 };
    const student = complete("20261109090200_student_enrollment");
    expect(() => validateEnrollmentHistory([...prefix, failed], REVIEWED_MIGRATIONS, student.checksum, true)).toThrow();
    expect(() => validateEnrollmentHistory([...prefix, { ...failed, migration_name: "unreviewed_renewal_migration" }], REVIEWED_MIGRATIONS, student.checksum)).toThrow();
  });
});
