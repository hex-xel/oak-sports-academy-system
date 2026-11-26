import type { AttendanceMark } from "@oak/shared";

/** Pure accounting effects; source authorization, timestamps, versions and journal writes remain server responsibilities. */
export type AttendanceTransition = Readonly<{
  changed: boolean; debitDelta: -1 | 0 | 1; resultingDebit: 0 | 1;
  reservationDelta: -1 | 0 | 1; opensAbsenceEpisode: boolean;
  closesAbsenceEpisode: boolean; invalidateMedicalState: boolean;
}>;

/**
 * Derive one assignment's transition without changing paid validity or total sessions.
 * @param before Committed current mark (Unmarked when no record exists).
 * @param after Requested explicit mark.
 * @returns Pure debit/reservation and absence-episode effects; same-mark is a no-op.
 * @throws Never for typed marks. Performs no I/O or mutation; caller must validate untrusted input.
 */
export function attendanceTransition(before: AttendanceMark, after: AttendanceMark): AttendanceTransition {
  const oldDebit = before === "Unmarked" ? 0 : 1;
  const resultingDebit = after === "Unmarked" ? 0 : 1;
  const debitDelta = (resultingDebit - oldDebit) as -1 | 0 | 1;
  const closesAbsenceEpisode = before === "Absent" && after !== "Absent";
  return {
    changed: before !== after, debitDelta, resultingDebit,
    reservationDelta: (-debitDelta || 0) as -1 | 0 | 1,
    opensAbsenceEpisode: after === "Absent" && before !== "Absent",
    closesAbsenceEpisode, invalidateMedicalState: closesAbsenceEpisode,
  };
}
