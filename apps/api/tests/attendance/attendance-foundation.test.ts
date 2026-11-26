import { describe, expect, it } from "vitest";
import type { AttendanceMark } from "@oak/shared";
import { attendanceTransition } from "../../src/modules/attendance/attendance-transition.js";
import { attendanceMarksSchema, absenceExplanationSchema, absenceDecisionSchema,
  attendanceHistoryQuerySchema } from "../../src/modules/attendance/attendance.schemas.js";

const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const row = { assignmentId: id, expectedAttendanceVersion: 0, mark: "Present" };
const batch = { operationId: id, expectedSessionVersion: 1, confirmed: true, changes: [row] };

describe("attendance accounting and strict boundaries", () => {
  const marks: AttendanceMark[] = ["Unmarked", "Present", "Absent"];
  for (const before of marks) for (const after of marks) {
    it(`${before} → ${after} conserves used plus reserved and isolates absence episodes`, () => {
      const result = attendanceTransition(before, after);
      expect(result.changed).toBe(before !== after);
      expect(result.debitDelta).toBe(Number(after !== "Unmarked") - Number(before !== "Unmarked"));
      expect(result.debitDelta + result.reservationDelta).toBe(0);
      expect(result.resultingDebit).toBe(Number(after !== "Unmarked"));
      expect(result.opensAbsenceEpisode).toBe(after === "Absent" && before !== "Absent");
      expect(result.closesAbsenceEpisode).toBe(before === "Absent" && after !== "Absent");
      expect(result.invalidateMedicalState).toBe(result.closesAbsenceEpisode);
    });
  }
  it("requires a new medical review after leaving and reentering Absent", () => {
    expect(attendanceTransition("Absent", "Present").invalidateMedicalState).toBe(true);
    expect(attendanceTransition("Present", "Absent").opensAbsenceEpisode).toBe(true);
    expect(attendanceTransition("Absent", "Absent")).toMatchObject({ changed: false, debitDelta: 0, opensAbsenceEpisode: false });
  });
  it("rejects forged accounting, duplicate canonical IDs, empty/oversized batches and unconfirmed writes", () => {
    expect(attendanceMarksSchema.safeParse(batch).success).toBe(true);
    for (const patch of [{ debit: 1 }, { confirmed: false }, { changes: [] },
      { changes: Array.from({ length: 11 }, () => row) },
      { changes: [row, { ...row, assignmentId: id.toUpperCase() }] },
      { changes: [{ ...row, studentId: id }] }, { changes: [{ ...row, mark: "Unmarked" }] },
      { changes: [{ ...row, expectedAttendanceVersion: 1 }] }]) {
      expect(attendanceMarksSchema.safeParse({ ...batch, ...patch }).success).toBe(false);
    }
    expect(attendanceMarksSchema.parse({ ...batch, changes: [{ ...row, expectedAttendanceVersion: 1, correctionReason: "  Corrected entry  " }] }).changes[0]?.correctionReason).toBe("Corrected entry");
  });
  it("bounds text and disallows Student-selected approval, credit or remote evidence", () => {
    const input = { operationId: id, expectedAttendanceVersion: 1, explanation: " Synthetic reason " };
    expect(absenceExplanationSchema.parse(input).explanation).toBe("Synthetic reason");
    for (const patch of [{ explanation: " " }, { explanation: "x".repeat(501) }, { credit: 1 }, { state: "Approved" }, { evidenceId: "https://example.com/file" }]) {
      expect(absenceExplanationSchema.safeParse({ ...input, ...patch }).success).toBe(false);
    }
    const decision = { operationId: id, expectedRequestVersion: 1, expectedAttendanceVersion: 1, decision: "ApproveMedical", reason: "Reviewed", confirmed: true };
    expect(absenceDecisionSchema.safeParse(decision).success).toBe(true);
    for (const patch of [{ confirmed: false }, { reason: " " }, { reason: "x".repeat(301) }, { expectedRequestVersion: 0 }, { debit: -1 }]) {
      expect(absenceDecisionSchema.safeParse({ ...decision, ...patch }).success).toBe(false);
    }
  });
  it("bounds inclusive history to 42 real calendar days without ownership overrides", () => {
    const query = { from: "2026-11-01", to: "2026-12-12" };
    expect(attendanceHistoryQuerySchema.safeParse(query).success).toBe(true);
    for (const patch of [{ to: "2026-12-13" }, { to: "2026-10-31" }, { from: "2026-02-30" }, { userId: id }, { limit: 51 }]) {
      expect(attendanceHistoryQuerySchema.safeParse({ ...query, ...patch }).success).toBe(false);
    }
  });
  it("accepts exact trimmed text limits and signed integer version ceilings but rejects overflow/fractions", () => {
    const explanation = { operationId: id, expectedAttendanceVersion: 2_147_483_647, explanation: "x".repeat(500) };
    const decision = { operationId: id, expectedRequestVersion: 2_147_483_647, expectedAttendanceVersion: 2_147_483_647, decision: "ApproveMedical", reason: "x".repeat(300), confirmed: true };
    expect(absenceExplanationSchema.safeParse(explanation).success).toBe(true); expect(absenceDecisionSchema.safeParse(decision).success).toBe(true);
    for (const version of [2_147_483_648, Number.MAX_SAFE_INTEGER, Infinity, NaN, -1, 0, 1.5]) {
      expect(absenceExplanationSchema.safeParse({ ...explanation, expectedAttendanceVersion: version }).success).toBe(false);
      expect(absenceDecisionSchema.safeParse({ ...decision, expectedRequestVersion: version }).success).toBe(false);
    }
    expect(absenceExplanationSchema.parse({ ...explanation, explanation: " x " }).explanation).toBe("x");
    expect(absenceDecisionSchema.parse({ ...decision, reason: " x " }).reason).toBe("x");
  });
});
