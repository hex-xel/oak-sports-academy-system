import { describe, expect, it, vi } from "vitest";
import type { AdminAbsenceDetail, AdminAbsencePage, AbsenceDecisionReceipt, DecideAbsenceRequest } from "@oak/shared";
import { AttendanceFailure } from "../../../web/src/components/admin/attendance/attendance-client.js";
import { createAbsenceReviewState } from "../../../web/src/components/admin/attendance/absence-review-state.js";
import { parseAbsenceDecisionReceipt, parseAbsenceReviewDetail, parseAbsenceReviewPage, type AbsenceReviewClient } from "../../../web/src/components/admin/attendance/absence-review-client.js";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const time = "2026-11-14T00:00:00.000Z";
const reason = { id: id(1), version: 1, state: "Pending" as const, explanation: "Synthetic reason", createdAt: time, supersededAt: null, evidence: null, decision: null };
const summary = { id: id(1), studentId: id(2), studentName: "Synthetic Student", attendanceId: id(3), attendanceVersion: 1, requestVersion: 1, state: "Pending" as const, superseded: false, startsAt: time, endsAt: "2026-11-14T01:00:00.000Z", coachName: "Synthetic Coach", submittedAt: time };
const page: AdminAbsencePage = { state: "Pending", retrievedAt: time, items: [summary], nextCursor: null };
const detail: AdminAbsenceDetail = { retrievedAt: time, summary, request: reason, history: [reason], nextCursor: null, canDecide: true, balance: { totalSessions: 10, usedSessions: 1, remainingSessions: 9, unconsumedReservations: 0 }, medicalCreditState: null };
function receipt(input: DecideAbsenceRequest): AbsenceDecisionReceipt {
  const approve = input.decision === "ApproveMedical";
  return { operationId: input.operationId, requestId: id(1), attendanceId: id(3), attendanceVersion: 1, requestVersion: 1, decisionId: id(5), decision: input.decision, state: approve ? "Approved" : "Rejected", creditId: approve ? id(6) : null, creditRevisionId: approve ? id(7) : null, creditVersion: approve ? 1 : null, medicalCreditState: approve ? "Available" : null, decidedAt: time };
}
function setup() {
  const client: AbsenceReviewClient = { identity: vi.fn(async () => id(10)), list: vi.fn(async () => page), detail: vi.fn(async () => detail), decide: vi.fn(async (_id: string, input: DecideAbsenceRequest) => receipt(input)), operation: vi.fn(async (_id: string, input: DecideAbsenceRequest) => receipt(input)), image: vi.fn(async () => new Blob(["Synthetic image"])) };
  const controller = createAbsenceReviewState(client, () => id(11)); controller.setAccount(id(10)); return { client, controller };
}
describe("private Admin absence review state and curated responses", () => {
  it("requires an explicit choice/note and freezes the reviewed original intent", async () => {
    const { controller, client } = setup(); await controller.select(id(1)); controller.review(); expect(controller.getSnapshot().review).toBeNull();
    controller.choice("ApproveMedical"); controller.note("  Reviewed synthetic note  "); controller.review();
    controller.note("Changed after review"); expect(controller.getSnapshot().review?.input.reason).toBe("Reviewed synthetic note");
    await controller.confirm(); expect(client.decide).toHaveBeenCalledTimes(1); expect(controller.getSnapshot().receipt?.state).toBe("Approved");
    expect(controller.getSnapshot().pending).toBeNull();
  });
  it("keeps the original packet on an unknown save and recovers without another mutation", async () => {
    const { controller, client } = setup(); vi.mocked(client.decide).mockRejectedValue(new AttendanceFailure(0, "Unknown save"));
    await controller.select(id(1)); controller.choice("Reject"); controller.note("Synthetic rejection"); controller.review(); await controller.confirm();
    const original = controller.getSnapshot().pending; expect(original?.input.operationId).toBe(id(11)); controller.discard(); expect(controller.getSnapshot().pending).toBe(original);
    await controller.recover(); expect(client.decide).toHaveBeenCalledTimes(1); expect(client.operation).toHaveBeenCalledWith(id(1), original!.input);
    expect(controller.getSnapshot().receipt?.state).toBe("Rejected");
  });
  it("retains the successful acknowledgement when post-commit refresh fails", async () => {
    const { controller, client } = setup(); await controller.select(id(1)); controller.choice("Reject"); controller.note("Synthetic note"); controller.review();
    vi.mocked(client.list).mockRejectedValue(new AttendanceFailure(0, "Offline")); vi.mocked(client.detail).mockRejectedValue(new AttendanceFailure(0, "Offline"));
    await controller.confirm(); expect(controller.getSnapshot().receipt?.state).toBe("Rejected"); expect(controller.getSnapshot().pending).toBeNull(); expect(controller.getSnapshot().notice).toContain("Decision saved");
  });
  it("clears private data on account changes and refuses writes after identity swap", async () => {
    const { controller, client } = setup(); await controller.select(id(1)); controller.choice("Reject"); controller.note("Private synthetic note"); controller.review();
    vi.mocked(client.identity).mockResolvedValue(id(12)); await controller.confirm(); expect(client.decide).not.toHaveBeenCalled();
    expect(controller.getSnapshot()).toMatchObject({ denied: true, detail: null, image: null, note: "", pending: null });
    controller.setAccount(null); expect(controller.getSnapshot().page).toBeNull();
  });
  it("does not navigate away from unsaved notes or poll through a cooldown", async () => {
    const { controller, client } = setup(); await controller.select(id(1)); controller.note("Keep note"); await controller.load("Approved"); expect(client.list).not.toHaveBeenCalled();
    controller.discard(); vi.mocked(client.list).mockRejectedValue(new AttendanceFailure(429, "Wait", 60)); await controller.load(); await controller.load();
    expect(client.list).toHaveBeenCalledTimes(1); expect(controller.getSnapshot().retryAt).toBeGreaterThan(Date.now());
  });
  it("ignores a late private response after the account is cleared", async () => {
    const { controller, client } = setup(); let resolve!: (value: AdminAbsenceDetail) => void;
    vi.mocked(client.detail).mockImplementation(() => new Promise(value => { resolve = value; }));
    const read = controller.select(id(1)); await Promise.resolve(); await Promise.resolve();
    controller.setAccount(null); resolve(detail); await read;
    expect(controller.getSnapshot()).toMatchObject({ detail: null, image: null, selectedId: null });
  });
  it("rejects inconsistent credit/target/order while curating list medical text away", () => {
    expect(parseAbsenceReviewDetail(detail, id(1))).toEqual(detail);
    expect(parseAbsenceReviewPage({ ...page, items: [{ ...summary, explanation: "Private text" }] }, "Pending").items[0]).not.toHaveProperty("explanation");
    expect(() => parseAbsenceReviewPage({ ...page, items: [summary, summary] }, "Pending")).toThrow();
    expect(() => parseAbsenceReviewDetail(detail, id(9))).toThrow();
    const value: DecideAbsenceRequest = { operationId: id(11), expectedRequestVersion: 1, expectedAttendanceVersion: 1, decision: "ApproveMedical", reason: "Synthetic note", confirmed: true };
    expect(() => parseAbsenceDecisionReceipt({ ...receipt(value), creditId: null }, id(1), value)).toThrow();
    const redeemed = { ...receipt(value), medicalCreditState: "AlreadyRedeemed", creditRevisionId: null, creditVersion: 2 };
    expect(parseAbsenceDecisionReceipt(redeemed, id(1), value)).toMatchObject({ medicalCreditState: "AlreadyRedeemed", creditRevisionId: null, creditVersion: 2 });
    expect(() => parseAbsenceDecisionReceipt({ ...redeemed, creditRevisionId: id(7) }, id(1), value)).toThrow();
    expect(parseAbsenceReviewDetail({ ...detail, medicalCreditState: "Redeemed" }, id(1)).medicalCreditState).toBe("Redeemed");
  });
});


describe("absence detail package balance decoding", () => {
  it("keeps the selected source package total and rejects inconsistent arithmetic", () => {
    const value = { ...detail, balance: { totalSessions: 13, usedSessions: 11, remainingSessions: 2, unconsumedReservations: 1 } };
    expect(parseAbsenceReviewDetail(value, detail.request.id).balance).toEqual(value.balance);
    expect(() => parseAbsenceReviewDetail({ ...value, balance: { ...value.balance, remainingSessions: 3 } }, detail.request.id)).toThrow();
  });
});
