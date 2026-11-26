import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AbsenceDecisionReceipt, DecideAbsenceRequest } from "@oak/shared";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { markAttendance } from "../../src/modules/attendance/attendance.service.js";
import { submitAbsenceExplanation } from "../../src/modules/attendance/absence-explanation.service.js";
import { listAbsenceReviews, getAbsenceReview, decideAbsenceReview, getAbsenceDecisionOperation } from "../../src/modules/attendance/absence-review.service.js";
import { getOwnAbsenceRequest, listOwnAttendance } from "../../src/modules/attendance/student-attendance.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { attendanceSource, attendanceInput, ownAttendanceResult } from "./helpers.js";
import * as auditService from "../../src/modules/audit/audit.service.js";
import { listAttendanceNotifications } from "../../src/modules/attendance/attendance-notifications.js";

const fixture = createSecurityDatabase({ concurrency: true }); let server: AppRuntime;
const operation = () => { const id = randomUUID(); fixture.ownAttendanceRecord("absence_operations", id); return id; };
const input = (decision: DecideAbsenceRequest["decision"] = "ApproveMedical"): DecideAbsenceRequest => ({ operationId: operation(), expectedRequestVersion: 1, expectedAttendanceVersion: 1, decision, reason: "Synthetic reviewed note", confirmed: true });
function track(r: AbsenceDecisionReceipt) {
  fixture.ownAttendanceRecord("absence_decisions", r.decisionId);
  if (r.creditId) fixture.ownAttendanceRecord("medical_carry_credits", r.creditId);
  if (r.creditRevisionId) fixture.ownAttendanceRecord("medical_credit_revisions", r.creditRevisionId);
  return r;
}
async function setup() {
  const source = await attendanceSource(fixture);
  const marked = ownAttendanceResult(fixture, await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, source.session.id,
    attendanceInput(fixture, [{ assignmentId: source.alice.id, expectedAttendanceVersion: 0, mark: "Absent" }]))));
  const attendanceId = marked.changes[0]!.attendanceId;
  const submission = await fixture.asUser(fixture.alice.id, tx => submitAbsenceExplanation(tx, attendanceId,
    { operationId: operation(), expectedAttendanceVersion: 1, explanation: "Synthetic medical explanation" }));
  fixture.ownAttendanceRecord("absence_requests", submission.requestId);
  return { source, attendanceId, requestId: submission.requestId };
}
const decide = async (id: string, value: DecideAbsenceRequest) => track(await fixture.asUser(fixture.actor.id, tx => decideAbsenceReview(tx, id, value)));
async function medicalSnapshot() {
  const [requests, decisions, credits, revisions, operations, grants, entries, audit] = await Promise.all([
    fixture.admin.absenceRequest.findMany({ orderBy: { id: "asc" } }), fixture.admin.absenceDecision.findMany({ orderBy: { id: "asc" } }),
    fixture.admin.medicalCarryCredit.findMany({ orderBy: { id: "asc" } }), fixture.admin.medicalCreditRevision.findMany({ orderBy: { id: "asc" } }),
    fixture.admin.absenceOperation.findMany({ orderBy: { operationId: "asc" } }), fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } }),
    fixture.admin.packageSessionEntry.findMany({ orderBy: { id: "asc" } }), fixture.admin.auditLog.findMany({ orderBy: { id: "asc" } }),
  ]); return { requests, decisions, credits, revisions, operations, grants, entries, audit };
}

describe("Admin versioned medical review and future-only credits", () => {
  it.each(["ApproveMedical", "Reject"] as const)("exposes only the Student's committed %s decision without duplicate notifications", async decision => {
    const s = await setup();
    expect((await fixture.asUser(fixture.alice.id, tx => listAttendanceNotifications(tx, {}))).items).toEqual([]);
    const value = input(decision); const receipt = await decide(s.requestId, value);
    await decide(s.requestId, value);
    const feed = await fixture.asUser(fixture.alice.id, tx => listAttendanceNotifications(tx, {}));
    expect(feed.items).toHaveLength(1);
    expect(feed.items[0]).toMatchObject({ id: receipt.decisionId, requestId: s.requestId, decision, reason: value.reason, historical: false });
    expect(JSON.stringify(feed)).not.toContain("Synthetic medical explanation");
    expect((await fixture.asUser(fixture.bob.id, tx => listAttendanceNotifications(tx, {}))).items).toEqual([]);
    await expect(fixture.asUser(fixture.bob.id, tx => listAttendanceNotifications(tx, { cursor: receipt.decisionId })))
      .rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(fixture.asUser(fixture.actor.id, tx => listAttendanceNotifications(tx, {}))).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("retains historical reason decisions after resubmission and supports owned pagination", async () => {
    const s = await setup(); const first = await decide(s.requestId, input("Reject"));
    const next = await fixture.asUser(fixture.alice.id, tx => submitAbsenceExplanation(tx, s.attendanceId,
      { operationId: operation(), expectedAttendanceVersion: 1, explanation: "Synthetic revised explanation" }));
    fixture.ownAttendanceRecord("absence_requests", next.requestId);
    const pendingReview = await fixture.asUser(fixture.alice.id, tx => listAttendanceNotifications(tx, {}));
    expect(pendingReview.items).toHaveLength(1);
    expect(pendingReview.items[0]).toMatchObject({ id: first.decisionId, historical: true });
    const second = await decide(next.requestId, { ...input("Reject"), expectedRequestVersion: next.version });
    const page = await fixture.asUser(fixture.alice.id, tx => listAttendanceNotifications(tx, { limit: 1 }));
    expect(page.items.map(item => item.id)).toEqual([second.decisionId]);
    expect(page.nextCursor).toBe(second.decisionId);
    const older = await fixture.asUser(fixture.alice.id, tx => listAttendanceNotifications(tx, { limit: 1, cursor: page.nextCursor! }));
    expect(older.items[0]).toMatchObject({ id: first.decisionId, historical: true });
    expect(older.nextCursor).toBeNull();
  });
  beforeAll(() => fixture.connect()); beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server.close()); afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });
  it("approves once, preserves Absent/current balance and recovers the original receipt without duplicate audit", async () => {
    const s = await setup(), value = input();
    const before = await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: s.source.aliceGrant.id } });
    const result = await decide(s.requestId, value);
    expect(result).toMatchObject({ state: "Approved", medicalCreditState: "Available", creditVersion: 1 });
    expect(await decide(s.requestId, value)).toEqual(result);
    expect(await fixture.asUser(fixture.actor.id, tx => getAbsenceDecisionOperation(tx, value.operationId))).toEqual(result);
    expect(await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: before.id } })).toEqual(before);
    expect(await fixture.admin.attendanceRecord.findUniqueOrThrow({ where: { id: s.attendanceId } })).toMatchObject({ mark: "ABSENT", debit: 1 });
    expect(await fixture.admin.medicalCarryCredit.count()).toBe(1); expect(await fixture.admin.medicalCreditRevision.count()).toBe(1);
    expect(await fixture.admin.auditLog.count({ where: { action: "ABSENCE_REVIEW_DECIDED" } })).toBe(1);
    const detail = await fixture.asUser(fixture.actor.id, tx => getAbsenceReview(tx, s.requestId, {}));
    expect(detail).toMatchObject({ canDecide: false, medicalCreditState: "Available", request: { state: "Approved", decision: { reason: value.reason } } });
    expect(await fixture.asUser(fixture.alice.id, tx => getOwnAbsenceRequest(tx, s.requestId, {}))).toMatchObject({ mark: "Absent", medicalCreditState: "Available", request: { state: "Approved" } });
  });
  it("rejects without credit, retains feedback and queues only the resubmitted version", async () => {
    const s = await setup(); await decide(s.requestId, input("Reject"));
    const next = await fixture.asUser(fixture.alice.id, tx => submitAbsenceExplanation(tx, s.attendanceId,
      { operationId: operation(), expectedAttendanceVersion: 1, explanation: "Synthetic updated reason" }));
    fixture.ownAttendanceRecord("absence_requests", next.requestId);
    const queue = await fixture.asUser(fixture.actor.id, tx => listAbsenceReviews(tx, {}));
    expect(queue.items.map(row => row.id)).toEqual([next.requestId]);
    const detail = await fixture.asUser(fixture.actor.id, tx => getAbsenceReview(tx, next.requestId, {}));
    expect(detail.history.map(row => row.state)).toEqual(["Pending", "Rejected"]);
    expect(await fixture.admin.medicalCarryCredit.count()).toBe(0);
    expect(JSON.stringify(queue)).not.toContain("Synthetic updated reason");
  });
  it("refuses Student access, stale versions, changed original payloads and duplicate different decisions", async () => {
    const s = await setup(); const value = input();
    await expect(fixture.asUser(fixture.alice.id, tx => listAbsenceReviews(tx, {}))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(decide(s.requestId, { ...input(), expectedAttendanceVersion: 2 })).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await decide(s.requestId, value);
    await expect(decide(s.requestId, { ...value, reason: "Changed note" })).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(decide(s.requestId, input("Reject"))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    expect(await fixture.admin.absenceDecision.count()).toBe(1);
  });
  it("serializes identical and competing decisions", async () => {
    const s = await setup(), value = input();
    const results = await Promise.all([decide(s.requestId, value), decide(s.requestId, value)]);
    expect(results[0]).toEqual(results[1]); expect(await fixture.admin.medicalCarryCredit.count()).toBe(1);
  });
  it("commits only one of competing approval/rejection operations", async () => {
    const s = await setup();
    const outcomes = await Promise.allSettled([decide(s.requestId, input()), decide(s.requestId, input("Reject"))]);
    expect(outcomes.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(await fixture.admin.absenceDecision.count()).toBe(1);
    expect(await fixture.admin.medicalCarryCredit.count()).toBeLessThanOrEqual(1);
  });
  it("serializes approval against a reset without leaving an available credit", async () => {
    const s = await setup();
    const outcomes = await Promise.allSettled([decide(s.requestId, input()), fixture.asUser(fixture.actor.id, async tx => ownAttendanceResult(fixture,
      await markAttendance(tx, s.source.session.id, attendanceInput(fixture, [{ assignmentId: s.source.alice.id, expectedAttendanceVersion: 1, mark: "Unmarked", correctionReason: "Synthetic race correction" }]))))]);
    expect(outcomes[1]!.status).toBe("fulfilled");
    expect(await fixture.admin.medicalCarryCredit.count({ where: { state: "AVAILABLE" } })).toBe(0);
    expect(await fixture.admin.attendanceRecord.findUniqueOrThrow({ where: { id: s.attendanceId } })).toMatchObject({ mark: "UNMARKED", debit: 0 });
  });
  it("binds queue pagination to its filter and current anchor", async () => {
    const s = await setup();
    const marked = ownAttendanceResult(fixture, await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, s.source.session.id,
      attendanceInput(fixture, [{ assignmentId: s.source.bob.id, expectedAttendanceVersion: 0, mark: "Absent" }]))));
    const submitted = await fixture.asUser(fixture.bob.id, tx => submitAbsenceExplanation(tx, marked.changes[0]!.attendanceId,
      { operationId: operation(), expectedAttendanceVersion: 1, explanation: "Synthetic second Student reason" }));
    fixture.ownAttendanceRecord("absence_requests", submitted.requestId);
    const first = await fixture.asUser(fixture.actor.id, tx => listAbsenceReviews(tx, { limit: 1 })); expect(first.nextCursor).not.toBeNull();
    const second = await fixture.asUser(fixture.actor.id, tx => listAbsenceReviews(tx, { limit: 1, cursor: first.nextCursor }));
    expect(second.items).toHaveLength(1); expect(second.items[0]!.id).not.toBe(first.items[0]!.id);
    await expect(fixture.asUser(fixture.actor.id, tx => listAbsenceReviews(tx, { limit: 1, cursor: first.nextCursor, state: "Approved" }))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await decide(first.items[0]!.id, input("Reject"));
    await expect(fixture.asUser(fixture.actor.id, tx => listAbsenceReviews(tx, { limit: 1, cursor: first.nextCursor }))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
  });
  it("preserves original approval after an audited reset voids the current credit", async () => {
    const s = await setup(), value = input(); const original = await decide(s.requestId, value);
    ownAttendanceResult(fixture, await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, s.source.session.id,
      attendanceInput(fixture, [{ assignmentId: s.source.alice.id, expectedAttendanceVersion: 1, mark: "Unmarked", correctionReason: "Synthetic mistaken attendance" }]))));
    expect(await decide(s.requestId, value)).toEqual(original);
    expect((await fixture.asUser(fixture.actor.id, tx => getAbsenceReview(tx, s.requestId, {}))).medicalCreditState).toBe("Void");
    expect(await fixture.admin.medicalCarryCredit.count({ where: { state: "AVAILABLE" } })).toBe(0);
    const own = await fixture.asUser(fixture.alice.id, tx => getOwnAbsenceRequest(tx, s.requestId, {}));
    expect(own).toMatchObject({ mark: "Unmarked", medicalCreditState: "Void", request: { state: "Approved" } });
    expect(own.request.supersededAt).not.toBeNull();
    const day = (value: Date) => new Date(value.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
    const page = await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, { from: day(s.source.session.startsAt), to: day(s.source.session.startsAt) }));
    expect(page.items.find(row => row.attendanceId === s.attendanceId)).toMatchObject({ request: null, previousRequestId: s.requestId, medicalCreditState: "Void" });
    await expect(fixture.asUser(fixture.bob.id, tx => getOwnAbsenceRequest(tx, s.requestId, {}))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    ownAttendanceResult(fixture, await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, s.source.session.id,
      attendanceInput(fixture, [{ assignmentId: s.source.alice.id, expectedAttendanceVersion: 2, mark: "Absent", correctionReason: "Synthetic new absence episode" }]))));
    await decide(s.requestId, value);
    expect(await fixture.admin.medicalCarryCredit.count({ where: { state: "AVAILABLE" } })).toBe(0);
    const fresh = await fixture.asUser(fixture.alice.id, tx => submitAbsenceExplanation(tx, s.attendanceId,
      { operationId: operation(), expectedAttendanceVersion: 3, explanation: "Synthetic new episode explanation" }));
    fixture.ownAttendanceRecord("absence_requests", fresh.requestId);
    const approved = await decide(fresh.requestId, { ...input(), expectedAttendanceVersion: 3 });
    expect(approved.creditId).toBe(original.creditId); expect(approved.creditVersion).toBe(3);
    expect(await fixture.admin.medicalCarryCredit.count()).toBe(1);
    expect(await fixture.admin.medicalCreditRevision.count()).toBe(3);
  });
  it("rolls decision, credit, operation and audit back together", async () => {
    const s = await setup(), value = input(); const count = await fixture.admin.auditLog.count();
    await expect(fixture.asUser(fixture.actor.id, async tx => { track(await decideAbsenceReview(tx, s.requestId, value)); throw new Error("Synthetic rollback"); })).rejects.toThrow("Synthetic rollback");
    expect(await fixture.admin.absenceDecision.count()).toBe(0); expect(await fixture.admin.medicalCarryCredit.count()).toBe(0);
    expect(await fixture.admin.absenceOperation.count({ where: { operationId: value.operationId } })).toBe(0);
    expect(await fixture.admin.auditLog.count()).toBe(count);
    expect((await fixture.asUser(fixture.actor.id, tx => getAbsenceReview(tx, s.requestId, {}))).canDecide).toBe(true);
  });
  it("rolls back the SQL decision and credit when the actual audit append fails, then retries the original intent", async () => {
    const s = await setup(), value = input(); const before = await medicalSnapshot();
    const append = auditService.appendAudit;
    const failure = vi.spyOn(auditService, "appendAudit").mockImplementationOnce(async (tx, event) => {
      await append(tx, event); throw new Error("Synthetic post-audit failure");
    });
    try { await expect(decide(s.requestId, value)).rejects.toThrow("Synthetic post-audit failure"); }
    finally { failure.mockRestore(); }
    expect(await medicalSnapshot()).toEqual(before);
    expect((await decide(s.requestId, value)).state).toBe("Approved");
    expect(await fixture.admin.absenceDecision.count()).toBe(1); expect(await fixture.admin.medicalCarryCredit.count()).toBe(1);
    expect(await fixture.admin.auditLog.count({ where: { action: "ABSENCE_REVIEW_DECIDED" } })).toBe(1);
  });
  it("serializes rejection against a resubmission without duplicate versions or private text in receipts/audit", async () => {
    const s = await setup(); const value = { ...input("Reject"), reason: "Synthetic confidential reviewer note T022" };
    const nextInput = { operationId: operation(), expectedAttendanceVersion: 1, explanation: "Synthetic confidential resubmission T022" };
    const submitNext = () => fixture.asUser(fixture.alice.id, tx => submitAbsenceExplanation(tx, s.attendanceId, nextInput)).then(result => {
      fixture.ownAttendanceRecord("absence_requests", result.requestId); return result;
    });
    const settled = await Promise.allSettled([decide(s.requestId, value), submitNext()]);
    expect(settled[0]!.status).toBe("fulfilled");
    if (settled[1]!.status === "rejected") expect(settled[1]!.reason).toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    const next = await submitNext(); expect(next.version).toBe(2);
    expect(await fixture.admin.absenceRequest.count()).toBe(2); expect(await fixture.admin.absenceDecision.count()).toBe(1);
    expect(await fixture.admin.medicalCarryCredit.count()).toBe(0);
    const privateFree = JSON.stringify({ next, operations: await fixture.admin.absenceOperation.findMany(), audit: await fixture.admin.auditLog.findMany() });
    expect(privateFree).not.toContain(value.reason); expect(privateFree).not.toContain(nextInput.explanation);
    const current = await fixture.asUser(fixture.alice.id, tx => getOwnAbsenceRequest(tx, next.requestId, {}));
    expect(current.history.map(row => row.state)).toEqual(["Pending", "Rejected"]);
  });
  it("rejects malformed/overflow versions and overlong notes without changing a Pending source", async () => {
    const s = await setup(); const before = await medicalSnapshot();
    for (const patch of [{ expectedRequestVersion: 2_147_483_648 }, { expectedAttendanceVersion: -1 }, { expectedAttendanceVersion: 1.5 }, { reason: "x".repeat(301) }, { confirmed: false }]) {
      await expect(decide(s.requestId, { ...input(), ...patch } as DecideAbsenceRequest)).rejects.toThrow();
    }
    await expect(decide(s.requestId, { ...input(), expectedAttendanceVersion: 2_147_483_647 })).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    expect(await medicalSnapshot()).toEqual(before);
  });
  it("protects HTTP routes and rejects protected fields/empty notes", async () => {
    const s = await setup(), path = `/api/v1/admin/attendance/reasons/${s.requestId}/decision`;
    expect((await request(server.app).get("/api/v1/admin/attendance/reasons")).status).toBe(401);
    const student = (await createSession(fixture.alice.id, {}, fixture.runtime)).sessionToken;
    expect((await request(server.app).get("/api/v1/admin/attendance/reasons").set("Authorization", `Bearer ${student}`)).status).toBe(403);
    const admin = (await createSession(fixture.actor.id, {}, fixture.runtime)).sessionToken;
    expect((await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send({ ...input(), reason: " " })).status).toBe(400);
    expect((await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send({ ...input(), amount: 2 })).status).toBe(400);
    const saved = await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send(input("Reject"));
    expect(saved.status).toBe(200); track(saved.body as AbsenceDecisionReceipt);
    const feedPath = "/api/v1/student/attendance/notifications";
    expect((await request(server.app).get(feedPath)).status).toBe(401);
    expect((await request(server.app).get(`${feedPath}?studentId=${fixture.bob.id}`).set("Authorization", `Bearer ${student}`)).status).toBe(400);
    const feed = await request(server.app).get(feedPath).set("Authorization", `Bearer ${student}`);
    expect(feed.status).toBe(200);
    expect(feed.body.items).toMatchObject([{ requestId: s.requestId, decision: "Reject" }]);
  });
});
