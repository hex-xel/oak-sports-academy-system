import { describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: {} })); vi.mock("expo-secure-store", () => ({}));
import type { OwnAbsenceRequestDetail, OwnAttendanceSession } from "@oak/shared";
import { absenceOutcome } from "../../../mobile/features/attendance/absence-outcome.js";
import { createAbsenceFormState, type AbsenceFormGateway } from "../../../mobile/features/attendance/absence-form-state.js";
import { parseAbsenceDetail } from "../../../mobile/lib/absence-api.js";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const time = "2026-11-14T00:00:00.000Z";
const row: OwnAttendanceSession = { assignmentId: id(1), sessionId: id(2), startsAt: time, endsAt: "2026-11-14T01:00:00.000Z", timezone: "Asia/Manila", trainingKind: "module-1-group", program: null, coachName: "Synthetic Coach", areaName: "Synthetic Area", attendanceId: id(3), attendanceVersion: 1, mark: "Absent", request: { id: id(4), version: 1, state: "Pending" }, medicalCreditState: null };
function detail(state: "Pending" | "Approved" | "Rejected"): OwnAbsenceRequestDetail {
  const request = { id: id(4), version: 1, state, explanation: "Synthetic reason", createdAt: time, supersededAt: null, evidence: null,
    decision: state === "Pending" ? null : { decision: state === "Approved" ? "ApproveMedical" as const : "Reject" as const, reason: "Synthetic feedback", createdAt: time } };
  return { studentId: id(5), attendanceId: id(3), attendanceVersion: 1, mark: "Absent", retrievedAt: time, request, history: [request], nextCursor: null, medicalCreditState: state === "Approved" ? "Available" : null };
}
describe("Student current outcomes versus historical medical decisions", () => {
  it("lets live Approved/Rejected status override an older Pending class snapshot", () => {
    expect(absenceOutcome(row, detail("Approved"))).toMatchObject({ title: "Medical absence approved", canSubmit: false });
    expect(absenceOutcome(row, detail("Rejected"))).toMatchObject({ title: "Explanation rejected", canSubmit: true });
    expect(absenceOutcome(row, detail("Pending"))).toMatchObject({ title: "Explanation pending", canSubmit: false });
  });
  it("never advertises a voided/historical approval as a usable credit", () => {
    const approved = detail("Approved"); const historical = { ...approved, mark: "Unmarked" as const, attendanceVersion: 2, medicalCreditState: "Void" as const, request: { ...approved.request, supersededAt: time }, history: [{ ...approved.request, supersededAt: time }] };
    expect(absenceOutcome(row, historical)).toMatchObject({ title: "Previous attendance explanation", canSubmit: false });
    expect(absenceOutcome(row, approved, true).canSubmit).toBe(false);
    expect(absenceOutcome(row, { ...approved, medicalCreditState: null }).message).toContain("Refresh attendance");
    expect(absenceOutcome(row, approved).message).toContain("current package is not refunded");
  });
  it("uses the latest same-episode version rather than an older rejected selected request", () => {
    const old = detail("Rejected"), latest = detail("Pending").request;
    expect(absenceOutcome(row, { ...old, history: [{ ...latest, id: id(8), version: 2 }, old.request] }).canSubmit).toBe(false);
  });
  it("keeps historical form controllers read-only even through direct action calls", async () => {
    const gateway: AbsenceFormGateway = { submit: vi.fn(), operation: vi.fn(), detail: vi.fn(async () => detail("Rejected")), upload: vi.fn(), status: vi.fn(), remove: vi.fn() };
    const controller = createAbsenceFormState(id(5), { ...row, request: null }, gateway, () => id(9), Date.now, id(4));
    await controller.history(); controller.text("New text"); await controller.submit();
    expect(controller.getSnapshot().text).toBe(""); expect(gateway.submit).not.toHaveBeenCalled();
    expect(gateway.detail).toHaveBeenCalledWith(id(5), id(3), id(4), null, false);
  });
  it("curates current credit separately and rejects an available credit on non-Absent attendance", () => {
    const approved = detail("Approved"); expect(parseAbsenceDetail(approved, id(5), id(3), id(4)).medicalCreditState).toBe("Available");
    expect(() => parseAbsenceDetail({ ...approved, mark: "Present" }, id(5), id(3), id(4))).toThrow();
    expect(() => parseAbsenceDetail({ ...approved, medicalCreditState: "Spent" }, id(5), id(3), id(4))).toThrow();
  });
  it("explains a redeemed benefit without promising another available credit", () => {
    const redeemed = { ...detail("Approved"), medicalCreditState: "Redeemed" as const };
    expect(absenceOutcome(row, redeemed).message).toContain("no additional credit");
    expect(absenceOutcome(row, redeemed, true).message).toContain("preserved");
    expect(parseAbsenceDetail({ ...redeemed, mark: "Present" }, id(5), id(3), id(4)).medicalCreditState).toBe("Redeemed");
  });
});
