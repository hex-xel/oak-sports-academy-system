import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AttendanceMarkReceipt, MarkAttendanceRequest } from "@oak/shared";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "../scheduling/helpers.js";
import type { AttendanceTable } from "../../scripts/helpers/attendance-security.js";
import { getAttendanceOperation, markAttendance } from "../../src/modules/attendance/attendance.service.js";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";
import { listSchedulingCandidates } from "../../src/modules/scheduling/scheduling.service.js";

const fixture = createSecurityDatabase({ concurrency: true });
const owned = (table: AttendanceTable) => { const id = randomUUID(); fixture.ownAttendanceRecord(table, id); return id; };
function track(receipt: AttendanceMarkReceipt) {
  for (const row of receipt.changes) {
    fixture.ownAttendanceRecord("attendance_records", row.attendanceId);
    fixture.ownAttendanceRecord("attendance_revisions", row.revisionId);
    fixture.ownAttendanceRecord("package_session_entries", row.entryId);
    if (row.medicalCreditRevisionId) fixture.ownAttendanceRecord("medical_credit_revisions", row.medicalCreditRevisionId);
  }
  return receipt;
}
async function submit(sessionId: string, changes: MarkAttendanceRequest["changes"], operationId: string = owned("attendance_operations")) {
  const input: MarkAttendanceRequest = { operationId, expectedSessionVersion: 1, confirmed: true, changes };
  const receipt = track(await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, sessionId, input)));
  return { input, receipt };
}
const history = () => schedulingFixture(fixture, { confirmationAt: new Date(Date.now() - 2 * 86_400_000), sessionAt: new Date(Date.now() - 3 * 3_600_000) });

async function approveSyntheticReason(attendanceId: string) {
  const record = await fixture.admin.attendanceRecord.findUniqueOrThrow({ where: { id: attendanceId } });
  const submission = owned("absence_operations"); const review = owned("absence_operations");
  await fixture.admin.absenceOperation.create({ data: { operationId: submission, actorId: record.studentId, kind: "SUBMIT", targetId: record.id, requestHash: "a".repeat(64), receipt: {} } });
  const request = await fixture.admin.absenceRequest.create({ data: { id: owned("absence_requests"), operationId: submission,
    attendanceId: record.id, studentId: record.studentId, entitlementId: record.entitlementId, episodeId: record.absenceEpisodeId!,
    version: 1, explanation: "Synthetic medical reason" } });
  await fixture.admin.absenceOperation.create({ data: { operationId: review, actorId: fixture.actor.id, kind: "DECIDE", targetId: request.id, requestHash: "b".repeat(64), receipt: {} } });
  const decision = await fixture.admin.absenceDecision.create({ data: { id: owned("absence_decisions"), requestId: request.id,
    attendanceId: record.id, studentId: record.studentId, episodeId: request.episodeId, operationId: review, actorId: fixture.actor.id,
    expectedAttendanceVersion: record.version, decision: "APPROVE_MEDICAL", reason: "Synthetic review" } });
  await fixture.admin.absenceRequest.update({ where: { id: request.id }, data: { state: "APPROVED" } });
  const credit = await fixture.admin.medicalCarryCredit.create({ data: { id: owned("medical_carry_credits"), attendanceId: record.id,
    studentId: record.studentId, entitlementId: record.entitlementId, episodeId: request.episodeId, sourceDecisionId: decision.id, state: "AVAILABLE", version: 1 } });
  await fixture.admin.medicalCreditRevision.create({ data: { id: owned("medical_credit_revisions"), creditId: credit.id,
    attendanceId: record.id, studentId: record.studentId, entitlementId: record.entitlementId, episodeId: request.episodeId,
    sourceDecisionId: decision.id, version: 1, action: "EARN", operationId: review, actorId: fixture.actor.id } });
  return { request, credit };
}

describe("restricted atomic from-start attendance accounting", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterAll(() => fixture.close());

  it("consumes once, corrects with zero delta, resets to a reservation and replays the original receipt", async () => {
    const seed = await history(); const paid = await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.aliceGrant.id } });
    const first = await submit(seed.session.id, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }]);
    expect(first.receipt.changes[0]).toMatchObject({ debitDelta: 1, version: 1, balance: { usedSessions: 1, remainingSessions: 9, unconsumedReservations: 0 } });
    await submit(seed.session.id, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 1, mark: "Absent", correctionReason: "Corrected mark" }]);
    const reset = await submit(seed.session.id, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 2, mark: "Unmarked", correctionReason: "Reset wrong entry" }]);
    expect(reset.receipt.changes[0]).toMatchObject({ debitDelta: -1, balance: { usedSessions: 0, remainingSessions: 10, unconsumedReservations: 1 } });
    const replay = await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, seed.session.id, first.input));
    expect(replay).toEqual(first.receipt);
    expect(await fixture.asUser(fixture.actor.id, tx => getAttendanceOperation(tx, first.input.operationId))).toEqual(first.receipt);
    expect(await fixture.admin.attendanceOperation.count()).toBe(3);
    expect(await fixture.admin.attendanceRevision.count()).toBe(3);
    const entries = await fixture.admin.packageSessionEntry.findMany();
    expect(entries.map(row => row.delta).sort()).toEqual([-1, 0, 1]);
    expect(await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: paid.id } })).toEqual(paid);
    const audit = await fixture.admin.auditLog.findMany();
    expect(audit).toHaveLength(3);
    const ordered = []; let previous = "0".repeat(64);
    for (let i = 0; i < audit.length; i++) {
      const row = audit.find(value => value.previousHash === previous);
      if (!row) throw new Error("Missing attendance audit link");
      ordered.push(row); previous = row.currentHash;
    }
    expect(verifyAuditChain(ordered).valid).toBe(true);
    expect(await fixture.admin.sessionAssignment.count({ where: { sessionId: seed.session.id } })).toBe(2);
  });

  it("rejects stale/foreign/no-op batches and changed operation payloads without partial debits", async () => {
    const seed = await history(); const first = await submit(seed.session.id, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }]);
    await expect(submit(seed.session.id, [
      { assignmentId: seed.alice.id, expectedAttendanceVersion: 1, mark: "Absent", correctionReason: "Synthetic correction" },
      { assignmentId: seed.bob.id, expectedAttendanceVersion: 1, mark: "Absent", correctionReason: "Stale choice" },
    ])).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(submit(seed.session.id, [{ assignmentId: randomUUID(), expectedAttendanceVersion: 0, mark: "Present" }])).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(submit(seed.session.id, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 1, mark: "Present", correctionReason: "No change" }])).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(submit(seed.session.id, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 1, mark: "Absent", correctionReason: "Different intent" }], first.input.operationId)).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    expect(await fixture.admin.attendanceRecord.count()).toBe(1);
    expect(await fixture.admin.packageSessionEntry.count()).toBe(1);
    expect(await fixture.admin.auditLog.count()).toBe(1);
  });

  it("requires a verified Admin, explicit confirmation and a started Published source", async () => {
    const seed = await schedulingFixture(fixture, { confirmationAt: new Date(Date.now() - 86_400_000), sessionAt: new Date(Date.now() + 3_600_000) });
    const input = { operationId: owned("attendance_operations"), expectedSessionVersion: 1, confirmed: true,
      changes: [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }] };
    await expect(fixture.asUser(fixture.alice.id, tx => markAttendance(tx, seed.session.id, input))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.asUser(fixture.actor.id, tx => markAttendance(tx, seed.session.id, input))).rejects.toMatchObject({ code: "ATTENDANCE_NOT_STARTED" });
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.oak_attendance_mark(${seed.session.id}::uuid,${JSON.stringify(input)}::jsonb)`).rejects.toThrow();
    await expect(fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`SELECT * FROM public.oak_attendance_mark(${seed.session.id}::uuid,${JSON.stringify({ ...input, confirmed: false })}::jsonb)`)).resolves.toEqual([{ outcome: "INVALID", receipt: null }]);
    expect(await fixture.admin.attendanceOperation.count()).toBe(0);
  });

  it("uses historical paid assignment evidence even after the original package expires", async () => {
    const seed = await schedulingFixture(fixture, { confirmationAt: new Date(Date.now() - 45 * 86_400_000), sessionAt: new Date(Date.now() - 44 * 86_400_000) });
    expect(seed.aliceGrant.endsAt.getTime()).toBeLessThan(Date.now());
    const result = await submit(seed.session.id, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Absent" }]);
    expect(result.receipt.changes[0]?.balance.usedSessions).toBe(1);
  });

  it("coalesces same-operation races and permits only one winner for different stale operations", async () => {
    const seed = await history(); const op = owned("attendance_operations");
    const choice = [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" as const }];
    const same = await Promise.all([submit(seed.session.id, choice, op), submit(seed.session.id, choice, op)]);
    expect(same[0]?.receipt).toEqual(same[1]?.receipt);
    const correction = [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 1, mark: "Absent" as const, correctionReason: "Concurrent correction" }];
    const distinct = await Promise.allSettled([submit(seed.session.id, correction), submit(seed.session.id, correction)]);
    expect(distinct.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(await fixture.admin.packageSessionEntry.count()).toBe(2);
    expect((await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.aliceGrant.id } })).usedSessions).toBe(1);
  });

  it("keeps the last package place eligible after nine debits and retains historical weekly fixed classes", async () => {
    const now = Date.now();
    const seed = await schedulingFixture(fixture, { confirmationAt: new Date(now - 20 * 86_400_000), sessionAt: new Date(now - 3 * 3_600_000) });
    for (const userId of [fixture.alice.id, fixture.bob.id]) {
      const enrollment = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { userId } });
      const birth = new Date(seed.session.startsAt); birth.setUTCFullYear(birth.getUTCFullYear() - 8);
      await fixture.admin.studentProfile.create({ data: { applicationId: enrollment.applicationId, firstName: "Synthetic", surname: "Fixture", gender: "female",
        dateOfBirth: birth, ageAtSubmission: 8, mobile: "9171234567", houseAndLot: "Synthetic", barangay: "Synthetic", municipality: "Taguig", province: "Metro Manila",
        validIdType: "school-id", guardianName: "Synthetic Guardian", guardianRelationship: "parent", guardianOccupation: "Synthetic", guardianContact: "9171234567" } });
    }
    const sessions = [{ id: seed.session.id, startsAt: seed.session.startsAt, assignmentId: seed.alice.id }];
    for (const days of [19, 17, 15, 13, 11, 9, 7, 5]) {
      const startsAt = new Date(now - days * 86_400_000);
      const session = await fixture.admin.groupTrainingSession.create({ data: { id: seed.owned("group_training_sessions"),
        ageBandId: seed.band.id, ageBandVersion: 1, coachId: seed.coach.id, areaId: seed.area.id, studentType: "NEW_WHITE_BELT",
        startsAt, endsAt: new Date(startsAt.getTime() + 90 * 60_000), state: "PUBLISHED", publishedAt: new Date(),
        displaySnapshot: { coachName: seed.coach.displayName, areaName: seed.area.displayName }, createdById: fixture.actor.id, updatedById: fixture.actor.id } });
      const assignment = await fixture.admin.sessionAssignment.create({ data: { id: seed.owned("session_assignments"), sessionId: session.id,
        studentId: fixture.alice.id, entitlementId: seed.aliceGrant.id, publishedAt: new Date(), eligibilitySnapshot: {}, createdById: fixture.actor.id } });
      sessions.push({ id: session.id, startsAt, assignmentId: assignment.id });
    }
    for (const session of sessions) await submit(session.id, [{ assignmentId: session.assignmentId, expectedAttendanceVersion: 0, mark: "Present" }]);
    const future = new Date(now + 8 * 3_600_000);
    future.setUTCHours(1, 0, 0, 0);
    future.setUTCDate(future.getUTCDate() + ((8 - future.getUTCDay()) % 7 || 7));
    const draft = await fixture.admin.groupTrainingSession.create({ data: { id: seed.owned("group_training_sessions"),
      ageBandId: seed.band.id, ageBandVersion: 1, coachId: seed.coach.id, areaId: seed.area.id, studentType: "NEW_WHITE_BELT",
      startsAt: future, endsAt: new Date(future.getTime() + 90 * 60_000), state: "DRAFT",
      displaySnapshot: { coachName: seed.coach.displayName, areaName: seed.area.displayName }, createdById: fixture.actor.id, updatedById: fixture.actor.id } });
    const candidates = await fixture.asUser(fixture.actor.id, tx => listSchedulingCandidates(tx, { sessionId: draft.id, limit: 50 }));
    expect(candidates.items.find(row => row.studentId === fixture.alice.id)).toMatchObject({ eligible: true, reason: null });
    const local = new Date(seed.session.startsAt.getTime() + 8 * 3_600_000);
    local.setUTCHours(0, 0, 0, 0); local.setUTCDate(local.getUTCDate() - (local.getUTCDay() + 6) % 7);
    const week = local.toISOString().slice(0, 10); const begins = local.getTime() - 8 * 3_600_000;
    const fixed = sessions.filter(row => row.startsAt.getTime() >= begins && row.startsAt.getTime() < begins + 7 * 86_400_000).length;
    const rows = await fixture.asUser(fixture.actor.id, tx => tx.$queryRaw<Array<{ outcome: string; details: { slots: { fixed: boolean }[] } | null }>>`
      SELECT * FROM public.oak_schedule_recommendation_inputs(${fixture.alice.id}::uuid,${week}::date)`);
    expect(rows[0]?.outcome).toBe(fixed > 2 ? "CONFLICT" : "OK");
    if (fixed <= 2) {
      expect(rows[0]?.details?.slots).toHaveLength(fixed);
      expect(rows[0]?.details?.slots.every(row => row.fixed)).toBe(true);
    }
    expect(await fixture.admin.sessionAssignment.count({ where: { studentId: fixture.alice.id, entitlementId: seed.aliceGrant.id } })).toBe(9);
    expect((await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.aliceGrant.id } })).usedSessions).toBe(9);
  });

  it.each(["Present", "Unmarked"] as const)("%s correction supersedes medical history and voids the unused credit atomically", async mark => {
    const seed = await history();
    const first = await submit(seed.session.id, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Absent" }]);
    const id = first.receipt.changes[0]!.attendanceId; const old = await approveSyntheticReason(id);
    const correction = await submit(seed.session.id, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 1, mark, correctionReason: "Correct original entry" }]);
    expect(correction.receipt.changes[0]).toMatchObject({ medicalCreditState: "Void", debitDelta: mark === "Unmarked" ? -1 : 0 });
    expect(correction.receipt.changes[0]?.medicalCreditRevisionId).not.toBeNull();
    expect((await fixture.admin.absenceRequest.findUniqueOrThrow({ where: { id: old.request.id } })).supersededAt).not.toBeNull();
    await submit(seed.session.id, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 2, mark: "Absent", correctionReason: "New corrected absence" }]);
    expect((await fixture.admin.attendanceRecord.findUniqueOrThrow({ where: { id } })).absenceEpisodeId).not.toBe(old.request.episodeId);
    expect((await fixture.admin.medicalCarryCredit.findUniqueOrThrow({ where: { id: old.credit.id } })).state).toBe("VOID");
    expect(await fixture.admin.medicalCreditRevision.count()).toBe(2);
  });
});
