import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "../scheduling/helpers.js";
import { ATTENDANCE_TABLES, checkAttendanceFoundationSecurity, type AttendanceTable } from "../../scripts/helpers/attendance-security.js";

const fixture = createSecurityDatabase();
const owned = (table: AttendanceTable) => { const id = randomUUID(); fixture.ownAttendanceRecord(table, id); return id; };

async function source() {
  const seed = await schedulingFixture(fixture);
  const attendance = await fixture.admin.attendanceRecord.create({ data: {
    id: owned("attendance_records"), assignmentId: seed.alice.id, studentId: fixture.alice.id,
    entitlementId: seed.aliceGrant.id, sessionId: seed.session.id, mark: "ABSENT", debit: 1,
    version: 1, absenceEpisodeId: randomUUID(), updatedById: fixture.actor.id,
  } });
  return { seed, attendance };
}

async function operation(actorId: string, targetId: string, kind: "SUBMIT" | "EVIDENCE" | "DECIDE") {
  return fixture.admin.absenceOperation.create({ data: { operationId: owned("absence_operations"), actorId,
    kind, targetId, requestHash: "a".repeat(64), receipt: {} } });
}

async function request(attendance: Awaited<ReturnType<typeof source>>["attendance"], version = 1) {
  const op = await operation(attendance.studentId, attendance.id, "SUBMIT");
  return fixture.admin.absenceRequest.create({ data: { id: owned("absence_requests"), operationId: op.operationId,
    attendanceId: attendance.id, studentId: attendance.studentId, entitlementId: attendance.entitlementId,
    episodeId: attendance.absenceEpisodeId!, version, explanation: "Synthetic medical explanation" } });
}

async function decide(input: Awaited<ReturnType<typeof request>>, decision: "APPROVE_MEDICAL" | "REJECT") {
  const op = await operation(fixture.actor.id, input.id, "DECIDE");
  const row = await fixture.admin.absenceDecision.create({ data: { id: owned("absence_decisions"), requestId: input.id,
    attendanceId: input.attendanceId, studentId: input.studentId, episodeId: input.episodeId,
    operationId: op.operationId, actorId: fixture.actor.id, expectedAttendanceVersion: 1, decision, reason: "Synthetic review" } });
  await fixture.admin.absenceRequest.update({ where: { id: input.id }, data: { state: decision === "REJECT" ? "REJECTED" : "APPROVED" } });
  return row;
}

describe("private medical foundation constraints (structural fixtures, not workflow acceptance)", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterAll(() => fixture.close());

  it("keeps all ten foundation tables closed and catalog security verifiable", async () => {
    expect(ATTENDANCE_TABLES).toHaveLength(10);
    await checkAttendanceFoundationSecurity(fixture.runtime, "oak_api_test");
    await expect(fixture.runtime.absenceRequest.findMany()).rejects.toThrow();
    await expect(fixture.runtime.absenceEvidence.findMany()).rejects.toThrow();
    await expect(fixture.runtime.medicalCarryCredit.findMany()).rejects.toThrow();
  });

  it("refuses unregistered medical dependencies before deleting any fixture data", async () => {
    const id = randomUUID();
    // Intentionally omit registry registration to exercise the cleanup refusal.
    // This exact UUID is generated here and never discovers/adopts an existing row.
    await fixture.admin.absenceOperation.create({ data: { operationId: id, actorId: fixture.alice.id,
      kind: "SUBMIT", targetId: randomUUID(), requestHash: "c".repeat(64), receipt: {} } });
    try {
      const users = await fixture.admin.user.count();
      await expect(fixture.reset()).rejects.toThrow("Unowned attendance dependency");
      expect(await fixture.admin.user.count()).toBe(users);
      expect(await fixture.admin.absenceOperation.findUnique({ where: { operationId: id } })).not.toBeNull();
    } finally {
      await fixture.admin.absenceOperation.delete({ where: { operationId: id } });
    }
  });

  it("resubmits only after rejection, retains the old text and forbids history replacement", async () => {
    const { attendance } = await source();
    const first = await request(attendance);
    await expect(request(attendance, 2)).rejects.toThrow();
    const decision = await decide(first, "REJECT");
    const second = await request(attendance, 2);
    expect(second.version).toBe(2);
    expect(await fixture.admin.absenceRequest.count()).toBe(2);
    await expect(fixture.admin.absenceRequest.update({ where: { id: first.id }, data: { explanation: "Replaced" } })).rejects.toThrow();
    await expect(fixture.admin.absenceDecision.update({ where: { id: decision.id }, data: { reason: "Replaced" } })).rejects.toThrow();
    const credit = { id: owned("medical_carry_credits"), attendanceId: attendance.id, studentId: attendance.studentId,
      entitlementId: attendance.entitlementId, episodeId: first.episodeId, sourceDecisionId: decision.id, state: "AVAILABLE", version: 1 };
    await expect(fixture.admin.medicalCarryCredit.create({ data: credit })).rejects.toThrow();
  });

  it("allows one future-only credit, preserves balance and voids without deleting the decision", async () => {
    const { attendance, seed } = await source();
    const input = await request(attendance); const decision = await decide(input, "APPROVE_MEDICAL");
    const data = { id: owned("medical_carry_credits"), attendanceId: attendance.id, studentId: attendance.studentId,
      entitlementId: attendance.entitlementId, episodeId: input.episodeId, sourceDecisionId: decision.id, state: "AVAILABLE", version: 1 };
    const credit = await fixture.admin.medicalCarryCredit.create({ data });
    const earn = await fixture.admin.medicalCreditRevision.create({ data: { id: owned("medical_credit_revisions"),
      creditId: credit.id, attendanceId: attendance.id, studentId: attendance.studentId, entitlementId: attendance.entitlementId,
      episodeId: input.episodeId, sourceDecisionId: decision.id, version: 1, action: "EARN", operationId: decision.operationId, actorId: fixture.actor.id } });
    await expect(fixture.admin.medicalCreditRevision.update({ where: { id: earn.id }, data: { action: "VOID" } })).rejects.toThrow();
    await expect(fixture.admin.medicalCarryCredit.create({ data: { ...data, id: owned("medical_carry_credits") } })).rejects.toThrow();
    await expect(request(attendance, 2)).rejects.toThrow();
    await expect(fixture.admin.medicalCarryCredit.update({ where: { id: credit.id }, data: { amount: 2, version: 2 } })).rejects.toThrow();
    await expect(fixture.admin.medicalCarryCredit.update({ where: { id: credit.id }, data: { state: "APPLIED", version: 2 } })).rejects.toThrow();
    await fixture.admin.attendanceRecord.update({ where: { id: attendance.id }, data: { mark: "PRESENT", absenceEpisodeId: null, version: 2 } });
    await expect(fixture.admin.medicalCarryCredit.update({ where: { id: credit.id }, data: { state: "AVAILABLE", version: 2 } })).rejects.toThrow();
    await fixture.admin.medicalCarryCredit.update({ where: { id: credit.id }, data: { state: "VOID", version: 2 } });
    await fixture.admin.medicalCreditRevision.create({ data: { id: owned("medical_credit_revisions"),
      creditId: credit.id, attendanceId: attendance.id, studentId: attendance.studentId, entitlementId: attendance.entitlementId,
      episodeId: input.episodeId, sourceDecisionId: decision.id, version: 2, action: "VOID", operationId: randomUUID(), actorId: fixture.actor.id } });
    expect(await fixture.admin.medicalCreditRevision.count()).toBe(2);
    expect(await fixture.admin.absenceDecision.count()).toBe(1);
    expect((await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.aliceGrant.id } })).usedSessions).toBe(0);
    // Structural setup intentionally does not run the future attendance debit writer.
    // This assertion proves medical storage alone cannot change its paid projection.
  });

  it("binds optional Ready evidence to the exact owner/episode and bounds images", async () => {
    const { attendance } = await source();
    const op = await operation(attendance.studentId, attendance.id, "EVIDENCE"); const id = owned("absence_evidence");
    const data = { id, operationId: op.operationId, attendanceId: attendance.id, studentId: attendance.studentId,
      entitlementId: attendance.entitlementId, episodeId: attendance.absenceEpisodeId!, objectKey: `absence/${attendance.studentId}/${id}.png`,
      mimeType: "image/png", byteSize: 5120, checksum: "b".repeat(64), width: 400, height: 400 };
    await expect(fixture.admin.absenceEvidence.create({ data: { ...data, width: 399 } })).rejects.toThrow();
    await expect(fixture.admin.absenceEvidence.create({ data: { ...data, mimeType: "application/pdf" } })).rejects.toThrow();
    await expect(fixture.admin.absenceEvidence.create({ data: { ...data, studentId: fixture.bob.id } })).rejects.toThrow();
    await fixture.admin.absenceEvidence.create({ data });
    const submit = await operation(attendance.studentId, attendance.id, "SUBMIT");
    const input = { id: owned("absence_requests"), operationId: submit.operationId, attendanceId: attendance.id,
      studentId: attendance.studentId, entitlementId: attendance.entitlementId, episodeId: attendance.absenceEpisodeId!,
      version: 1, explanation: "Synthetic explanation", evidenceId: id };
    await expect(fixture.admin.absenceRequest.create({ data: input })).rejects.toThrow();
    await fixture.admin.absenceEvidence.update({ where: { id }, data: { state: "READY", readyAt: new Date() } });
    await expect(fixture.admin.absenceRequest.create({ data: { ...input, episodeId: randomUUID() } })).rejects.toThrow();
    await fixture.admin.absenceRequest.create({ data: input });
    expect((await fixture.admin.absenceRequest.findUniqueOrThrow({ where: { id: input.id } })).evidenceId).toBe(id);
  });
});
