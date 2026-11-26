import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AbsenceSubmissionReceipt, SubmitAbsenceExplanationRequest } from "@oak/shared";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { markAttendance } from "../../src/modules/attendance/attendance.service.js";
import { submitAbsenceExplanation, getAbsenceSubmissionOperation } from "../../src/modules/attendance/absence-explanation.service.js";
import { getOwnAbsenceRequest } from "../../src/modules/attendance/student-attendance.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { attendanceSource, attendanceInput, ownAttendanceResult } from "./helpers.js";

const fixture = createSecurityDatabase({ concurrency: true }); let server: AppRuntime;
const ownedOp = () => { const id = randomUUID(); fixture.ownAttendanceRecord("absence_operations", id); return id; };
const track = (receipt: AbsenceSubmissionReceipt) => { fixture.ownAttendanceRecord("absence_requests", receipt.requestId); return receipt; };
async function setup() {
  const source = await attendanceSource(fixture);
  const changes = [source.alice, source.bob].map(row => ({ assignmentId: row.id, mark: "Absent" as const, expectedAttendanceVersion: 0 }));
  const receipt = ownAttendanceResult(fixture, await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, source.session.id,
    attendanceInput(fixture, changes))));
  return { source, alice: receipt.changes.find(row => row.assignmentId === source.alice.id)!.attendanceId,
    bob: receipt.changes.find(row => row.assignmentId === source.bob.id)!.attendanceId };
}
const input = (): SubmitAbsenceExplanationRequest => ({ operationId: ownedOp(), expectedAttendanceVersion: 1, explanation: "Synthetic absence explanation" });
async function submit(attendanceId: string, value: SubmitAbsenceExplanationRequest, userId: string = fixture.alice.id) {
  return track(await fixture.asUser(userId, tx => submitAbsenceExplanation(tx, attendanceId, value)));
}
async function readyEvidence(attendanceId: string, userId: string = fixture.alice.id) {
  // Structural Ready metadata isolates attachment authorization; real image/provider behavior is covered in T017.
  const a = await fixture.admin.attendanceRecord.findUniqueOrThrow({ where: { id: attendanceId } });
  const operationId = ownedOp(), id = randomUUID(); fixture.ownAttendanceRecord("absence_evidence", id);
  await fixture.admin.absenceOperation.create({ data: { operationId, actorId: userId, kind: "EVIDENCE", targetId: a.id, requestHash: "a".repeat(64), receipt: { evidenceId: id, attendanceVersion: 1 } } });
  return fixture.admin.absenceEvidence.create({ data: { id, operationId, attendanceId: a.id, studentId: userId, entitlementId: a.entitlementId,
    episodeId: a.absenceEpisodeId!, objectKey: `absence/${userId}/${id}.png`, mimeType: "image/png", byteSize: 5120, checksum: "a".repeat(64),
    width: 400, height: 400, state: "READY", readyAt: new Date() } });
}

describe("own atomic absence explanation submission/recovery", () => {
  beforeAll(() => fixture.connect()); beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server.close()); afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });
  it("trims optional-text-only submission, returns original receipt, retains history and never changes balances/credits", async () => {
    const seed = await setup(); const payload = { ...input(), explanation: "  Synthetic own reason  " };
    const before = await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.source.aliceGrant.id } });
    const saved = await submit(seed.alice, payload); expect(saved).toMatchObject({ studentId: fixture.alice.id, attendanceId: seed.alice, version: 1, state: "Pending" });
    expect(await submit(seed.alice, payload)).toEqual(saved);
    expect(await fixture.asUser(fixture.alice.id, tx => getAbsenceSubmissionOperation(tx, payload.operationId))).toEqual(saved);
    const detail = await fixture.asUser(fixture.alice.id, tx => getOwnAbsenceRequest(tx, saved.requestId, {}));
    expect(detail.request).toMatchObject({ explanation: "Synthetic own reason", state: "Pending", evidence: null });
    expect(await fixture.admin.absenceRequest.count()).toBe(1);
    expect(await fixture.admin.auditLog.count({ where: { action: "ABSENCE_EXPLANATION_SUBMITTED" } })).toBe(1);
    expect(await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.source.aliceGrant.id } })).toEqual(before);
    expect(await fixture.admin.medicalCarryCredit.count()).toBe(0);
  });
  it("serializes identical and distinct competing operations without duplicate Pending requests", async () => {
    const seed = await setup(); const payload = input();
    const both = await Promise.all([submit(seed.alice, payload), submit(seed.alice, payload)]); expect(both[0]).toEqual(both[1]);
    const other = await Promise.allSettled([submit(seed.bob, input(), fixture.bob.id), submit(seed.bob, input(), fixture.bob.id)]);
    expect(other.filter(row => row.status === "fulfilled")).toHaveLength(1); expect(await fixture.admin.absenceRequest.count()).toBe(2);
  });
  it("refuses changed operation payloads, foreign targets/evidence, stale versions and protected-field injection", async () => {
    const seed = await setup(); const evidence = await readyEvidence(seed.alice); const payload = input();
    await expect(submit(seed.bob, { ...input(), evidenceId: evidence.id }, fixture.bob.id)).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(submit(seed.alice, input(), fixture.bob.id)).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(submit(seed.alice, { ...input(), expectedAttendanceVersion: 2 })).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    const saved = await submit(seed.alice, { ...payload, evidenceId: evidence.id });
    await expect(submit(seed.alice, { ...payload, explanation: "Changed text", evidenceId: evidence.id })).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(fixture.asUser(fixture.bob.id, tx => getAbsenceSubmissionOperation(tx, payload.operationId))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    const auth = (await createSession(fixture.alice.id, {}, fixture.runtime)).sessionToken;
    const injected = await request(server.app).post(`/api/v1/student/attendance/${seed.alice}/explanations`).set("Authorization", `Bearer ${auth}`).send({ ...input(), state: "Approved", credit: 1 });
    expect(injected.status).toBe(400); expect(saved.requestId).toBeDefined();
  });
  it("allows a new version only after explicit rejection and preserves the earlier explanation", async () => {
    const seed = await setup(); const first = await submit(seed.alice, input());
    await expect(submit(seed.alice, input())).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    const record = await fixture.admin.attendanceRecord.findUniqueOrThrow({ where: { id: seed.alice } });
    const decisionOp = ownedOp(), decisionId = randomUUID(); fixture.ownAttendanceRecord("absence_decisions", decisionId);
    await fixture.admin.absenceOperation.create({ data: { operationId: decisionOp, actorId: fixture.actor.id, kind: "DECIDE", targetId: first.requestId, requestHash: "b".repeat(64), receipt: {} } });
    await fixture.admin.absenceDecision.create({ data: { id: decisionId, operationId: decisionOp, requestId: first.requestId, attendanceId: seed.alice,
      studentId: fixture.alice.id, episodeId: record.absenceEpisodeId!, actorId: fixture.actor.id, expectedAttendanceVersion: 1, decision: "REJECT", reason: "Synthetic feedback" } });
    await fixture.admin.absenceRequest.update({ where: { id: first.requestId }, data: { state: "REJECTED" } });
    const second = await submit(seed.alice, { ...input(), explanation: "Synthetic revised reason" }); expect(second.version).toBe(2);
    const history = await fixture.asUser(fixture.alice.id, tx => getOwnAbsenceRequest(tx, second.requestId, {}));
    expect(history.history.map(row => row.version)).toEqual([2, 1]); expect(history.history[1]?.decision?.reason).toBe("Synthetic feedback");
  });
  it("rolls back request, operation and audit together and returns an original receipt after later attendance correction", async () => {
    const seed = await setup(); const payload = input(); const count = await fixture.admin.auditLog.count();
    await expect(fixture.asUser(fixture.alice.id, async tx => { track(await submitAbsenceExplanation(tx, seed.alice, payload)); throw new Error("Synthetic transaction rollback"); })).rejects.toThrow("Synthetic transaction rollback");
    expect(await fixture.admin.absenceRequest.count()).toBe(0); expect(await fixture.admin.absenceOperation.count({ where: { operationId: payload.operationId } })).toBe(0);
    expect(await fixture.admin.auditLog.count()).toBe(count);
    const original = await submit(seed.alice, payload);
    ownAttendanceResult(fixture, await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, seed.source.session.id,
      attendanceInput(fixture, [{ assignmentId: seed.source.alice.id, expectedAttendanceVersion: 1, mark: "Present", correctionReason: "Synthetic correction" }]))));
    expect(await submit(seed.alice, payload)).toEqual(original);
    expect((await fixture.asUser(fixture.alice.id, tx => getOwnAbsenceRequest(tx, original.requestId, {}))).request.supersededAt).not.toBeNull();
    await expect(submit(seed.alice, { ...input(), expectedAttendanceVersion: 2 })).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
  });
  it("mounts protected own submit/history/recovery and protects the separate Admin decision route", async () => {
    const seed = await setup(); const payload = input(); const path = `/api/v1/student/attendance/${seed.alice}/explanations`;
    expect((await request(server.app).post(path).send(payload)).status).toBe(401);
    const auth = (await createSession(fixture.alice.id, {}, fixture.runtime)).sessionToken;
    const response = await request(server.app).post(path).set("Authorization", `Bearer ${auth}`).send(payload);
    expect(response.status).toBe(200); track(response.body as AbsenceSubmissionReceipt); expect(response.headers["cache-control"]).toBe("no-store");
    const recovered = await request(server.app).get(`/api/v1/student/attendance/operations/${payload.operationId}`).set("Authorization", `Bearer ${auth}`);
    expect(recovered.body).toEqual(response.body); expect(JSON.stringify(recovered.body)).not.toContain(payload.explanation);
    expect((await request(server.app).post(`/api/v1/admin/attendance/reasons/${response.body.requestId}/decision`).send({})).status).toBe(401);
  });
});
