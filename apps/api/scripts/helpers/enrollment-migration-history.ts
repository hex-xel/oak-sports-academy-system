/** Prisma's migration metadata only; no SQL diagnostics, connection strings or participant data. */
export type MigrationHistoryRow = Readonly<{
  migration_name: string; checksum: string; finished_at: Date | null;
  rolled_back_at: Date | null; applied_steps_count: number;
}>;

/** The sole failed transaction reviewed for the owner-invoked enrollment recovery. */
export const STUDENT_ENROLLMENT_MIGRATION = "20261109090200_student_enrollment";

/**
 * Validate an exact successful migration prefix plus reviewed enrollment rollback attempts.
 * @param rows Read-only Prisma migration metadata, including any retained failed attempt.
 * @param expected Ordered repository migration allowlist.
 * @param checksum SHA256 of the unchanged Student enrollment migration file.
 * @param recovery Whether the explicit owner recovery command may inspect one unresolved attempt.
 * @param passwordRecoveryChecksum Optional reviewed local password recovery SQL checksum.
 * @returns Successful prefix count and whether the exact unresolved Student attempt is present.
 * @throws Static error on unknown, duplicate, partial, changed or unexplained history.
 * @remarks Pure. Recognizing an already rolled-back retry never marks a migration applied.
 */
export function validateEnrollmentHistory(rows: readonly MigrationHistoryRow[], expected: readonly string[],
  checksum: string, recovery = false, passwordRecoveryChecksum?: string): { completed: number; failedStudent: boolean } {
  const reject = () => new Error("Migration history requires owner review.");
  if (!/^[0-9a-f]{64}$/.test(checksum)) throw reject();
  const retryMatches = (row: MigrationHistoryRow) => row.migration_name === STUDENT_ENROLLMENT_MIGRATION &&
    row.checksum === checksum && row.finished_at === null && row.applied_steps_count === 0;
  const rolledBack = rows.filter(row => row.rolled_back_at !== null);
  const recoveredPassword = (row: MigrationHistoryRow) =>
    row.migration_name === "20261118090200_student_password_recovery" &&
    passwordRecoveryChecksum !== undefined && /^[0-9a-f]{64}$/.test(passwordRecoveryChecksum) &&
    row.checksum === passwordRecoveryChecksum && row.finished_at === null &&
    row.applied_steps_count === 0 &&
    rows.some(applied => applied.migration_name === row.migration_name &&
      applied.checksum === passwordRecoveryChecksum && applied.finished_at !== null && applied.rolled_back_at === null);
  if (rolledBack.some(row => !retryMatches(row) && !recoveredPassword(row))) throw reject();
  const active = rows.filter(row => row.rolled_back_at === null);
  const completed = active.filter(row => row.finished_at !== null);
  const unfinished = active.filter(row => row.finished_at === null);
  if (completed.length < 7 || completed.length > expected.length ||
    JSON.stringify(completed.map(row => row.migration_name).sort()) !== JSON.stringify(expected.slice(0, completed.length))) throw reject();
  if (unfinished.length && (!recovery || unfinished.length !== 1 || !retryMatches(unfinished[0]!) ||
    expected[completed.length] !== STUDENT_ENROLLMENT_MIGRATION)) throw reject();
  return { completed: completed.length, failedStudent: unfinished.length === 1 };
}
