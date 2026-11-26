import { describe, expect, it } from "vitest";
import { STUDENT_ENROLLMENT_MIGRATION, validateEnrollmentHistory, type MigrationHistoryRow } from "../../scripts/helpers/enrollment-migration-history.js";

const checksum = "a".repeat(64);
const expected = [...Array.from({ length: 7 }, (_, index) => `2026110100000${index}_synthetic`), STUDENT_ENROLLMENT_MIGRATION];
const complete = (name: string): MigrationHistoryRow => ({ migration_name: name, checksum: "b".repeat(64),
  finished_at: new Date("2026-11-09T05:00:00Z"), rolled_back_at: null, applied_steps_count: 1 });
const failed = (): MigrationHistoryRow => ({ migration_name: STUDENT_ENROLLMENT_MIGRATION, checksum,
  finished_at: null, rolled_back_at: null, applied_steps_count: 0 });
const prefix = () => expected.slice(0, -1).map(complete);

describe("reviewed enrollment migration recovery boundary", () => {
  it("accepts a rolled-back password recovery attempt only with a matching applied retry", () => {
    const name = "20261118090200_student_password_recovery";
    const recoveryChecksum = "c".repeat(64);
    const next = [...expected, name];
    const rollback = { ...failed(), migration_name: name, checksum: recoveryChecksum, rolled_back_at: new Date() };
    const applied = { ...complete(name), checksum: recoveryChecksum };
    const before = [...prefix(), complete(STUDENT_ENROLLMENT_MIGRATION), rollback];
    expect(() => validateEnrollmentHistory(before, next, checksum, false, recoveryChecksum)).toThrow();
    expect(() => validateEnrollmentHistory([...before, applied], next, checksum)).toThrow();
    expect(() => validateEnrollmentHistory([...before, applied], next, checksum, false, "d".repeat(64))).toThrow();
    expect(validateEnrollmentHistory([...before, applied], next, checksum, false, recoveryChecksum).completed).toBe(9);
    expect(() => validateEnrollmentHistory([...before, { ...applied, checksum: "d".repeat(64) }],
      next, checksum, false, recoveryChecksum)).toThrow();
  });
  it("accepts a normal exact prefix without inventing an applied Student migration", () => {
    expect(validateEnrollmentHistory(prefix(), expected, checksum)).toEqual({ completed: 7, failedStudent: false });
  });
  it("requires explicit recovery mode to inspect the exact failed Student attempt", () => {
    const rows = [...prefix(), failed()];
    expect(() => validateEnrollmentHistory(rows, expected, checksum)).toThrow();
    expect(validateEnrollmentHistory(rows, expected, checksum, true)).toEqual({ completed: 7, failedStudent: true });
  });
  it("keeps the same reviewed recovery boundary when a later Admin migration is added", () => {
    const next = [...expected, "20261109090300_admin_payment_decisions"];
    expect(validateEnrollmentHistory([...prefix(), failed()], next, checksum, true)).toEqual({ completed: 7, failedStudent: true });
    expect(validateEnrollmentHistory([...prefix(), complete(STUDENT_ENROLLMENT_MIGRATION)], next, checksum).completed).toBe(8);
    expect(() => validateEnrollmentHistory([...prefix(), complete(STUDENT_ENROLLMENT_MIGRATION),
      { ...failed(), migration_name: next[8]! }], next, checksum, true)).toThrow();
  });
  it("preserves reviewed rolled-back metadata and permits a separately successful retry", () => {
    const rolledBack = { ...failed(), rolled_back_at: new Date() };
    expect(validateEnrollmentHistory([...prefix(), rolledBack], expected, checksum).completed).toBe(7);
    expect(validateEnrollmentHistory([...prefix(), rolledBack, complete(STUDENT_ENROLLMENT_MIGRATION)], expected, checksum).completed).toBe(8);
  });
  it.each([
    { checksum: "c".repeat(64) }, { applied_steps_count: 1 }, { migration_name: "unexpected_migration" },
    { finished_at: new Date(), rolled_back_at: new Date() },
  ])("refuses unexplained rollback metadata %#", patch => {
    expect(() => validateEnrollmentHistory([...prefix(), { ...failed(), rolled_back_at: new Date(), ...patch }], expected, checksum, true)).toThrow();
  });
  it("rejects missing prerequisites, duplicate successful rows and multiple unresolved attempts", () => {
    expect(() => validateEnrollmentHistory([...prefix().slice(1), failed()], expected, checksum, true)).toThrow();
    expect(() => validateEnrollmentHistory([...prefix(), complete(expected[0]!)], expected, checksum)).toThrow();
    expect(() => validateEnrollmentHistory([...prefix(), failed(), failed()], expected, checksum, true)).toThrow();
  });
  it("never applies the historical enrollment recovery exception to a failed scheduling migration", () => {
    const scheduling = "20261111090000_scheduling_foundation";
    expect(() => validateEnrollmentHistory([...prefix(), complete(STUDENT_ENROLLMENT_MIGRATION),
      { ...failed(), migration_name: scheduling }], [...expected, scheduling], checksum, true)).toThrow();
  });
});
