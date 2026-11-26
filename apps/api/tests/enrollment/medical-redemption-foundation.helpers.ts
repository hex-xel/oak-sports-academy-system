import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { createSecurityDatabase } from "../helpers/db.js";
import type { attendanceSource } from "../attendance/helpers.js";
import type { renewalFoundationFixture } from "./renewal-foundation.helpers.js";
import type { AttendanceTable } from "../../scripts/helpers/attendance-security.js";

type AttendanceSource = Awaited<ReturnType<typeof attendanceSource>>;
type Activation = Awaited<ReturnType<ReturnType<typeof renewalFoundationFixture>["activate"]>>;

/**
 * Construct structural medical setup with every generated record registered to the guarded fixture.
 * @param fixture Verified local disposable fixture; never a development or provider client.
 * @returns Available-credit and redemption metadata constructors for scoped cleanup/rollback tests.
 * @throws On invalid ownership/SQL invariants. No real medical judgement, HTTP, image or Storage calls occur.
 */
export function medicalRedemptionFixture(fixture: ReturnType<typeof createSecurityDatabase>) {
  const own = (table: AttendanceTable) => { const id = randomUUID(); fixture.ownAttendanceRecord(table, id); return id; };
  // Registered privileged structural setup only; not real marking/medical-review
  // acceptance. Callers use rollback or the guarded child-first fixture cleanup.
  async function availableCredit(tx: Prisma.TransactionClient, seed: Pick<AttendanceSource,"aliceGrant"|"alice"|"session">) {
    const episode = randomUUID(); const studentId = fixture.alice.id; const entitlementId = seed.aliceGrant.id;
    const attendance = await tx.attendanceRecord.create({ data: { id: own("attendance_records"), assignmentId: seed.alice.id,
      studentId, entitlementId, sessionId: seed.session.id, mark: "ABSENT", debit: 1, version: 1,
      absenceEpisodeId: episode, updatedById: fixture.actor.id } });
    const submit = own("absence_operations"); const requestId = own("absence_requests"); const decisionOp = own("absence_operations"); const decisionId = own("absence_decisions");
    await tx.absenceOperation.create({ data: { operationId: submit, actorId: studentId, kind: "SUBMIT", targetId: attendance.id, requestHash: "a".repeat(64), receipt: {} } });
    await tx.absenceRequest.create({ data: { id: requestId, operationId: submit, attendanceId: attendance.id,
      studentId, entitlementId, episodeId: episode, version: 1, explanation: "Synthetic medical reason." } });
    await tx.absenceOperation.create({ data: { operationId: decisionOp, actorId: fixture.actor.id, kind: "DECIDE", targetId: requestId, requestHash: "b".repeat(64), receipt: {} } });
    await tx.absenceDecision.create({ data: { id: decisionId, requestId, attendanceId: attendance.id, studentId,
      episodeId: episode, operationId: decisionOp, actorId: fixture.actor.id, expectedAttendanceVersion: 1, decision: "APPROVE_MEDICAL", reason: "Synthetic approval." } });
    await tx.absenceRequest.update({ where: { id: requestId }, data: { state: "APPROVED" } });
    const credit = await tx.medicalCarryCredit.create({ data: { id: own("medical_carry_credits"), attendanceId: attendance.id,
      studentId, entitlementId, episodeId: episode, sourceDecisionId: decisionId, state: "AVAILABLE", version: 1 } });
    await tx.medicalCreditRevision.create({ data: { id: own("medical_credit_revisions"), creditId: credit.id, attendanceId: attendance.id,
      studentId, entitlementId, episodeId: episode, sourceDecisionId: decisionId, version: 1, action: "EARN", operationId: decisionOp, actorId: fixture.actor.id } });
    return credit;
  }
  type Credit = Awaited<ReturnType<typeof availableCredit>>;

  async function redeem(tx: Prisma.TransactionClient, credit: Credit, activation: Activation, enrollmentId: string,
    options: { skipDestination?: boolean; destinationId?: string; studentId?: string; operationId?: string } = {}) {
    const version = credit.version + 1;
    await tx.medicalCarryCredit.update({ where: { id: credit.id }, data: { state: "REDEEMED", version, updatedAt: activation.saved } });
    const revisionId = own("medical_credit_revisions");
    await tx.medicalCreditRevision.create({ data: { id: revisionId, creditId: credit.id, attendanceId: credit.attendanceId,
      studentId: credit.studentId, entitlementId: credit.entitlementId, episodeId: credit.episodeId,
      sourceDecisionId: credit.sourceDecisionId, version, action: "REDEEM", operationId: activation.op, actorId: fixture.actor.id, createdAt: activation.saved } });
    if (options.skipDestination) return null;
    const destinationId = randomUUID(); fixture.ownRenewalRecord("medical_credit_redemptions", destinationId);
    return tx.medicalCreditRedemption.create({ data: { id: destinationId, creditId: credit.id,
      attendanceId: credit.attendanceId, studentId: options.studentId ?? credit.studentId, entitlementId: credit.entitlementId,
      enrollmentId, sourceCycle: 0, episodeId: credit.episodeId, sourceDecisionId: credit.sourceDecisionId,
      creditVersion: version, revisionId, activationId: activation.id, destinationEntitlementId: options.destinationId ?? activation.next,
      destinationCycle: 1, operationId: options.operationId ?? activation.op, actorId: fixture.actor.id,
      redemptionBatchId: activation.batch, redeemedAt: activation.saved } });
  }

  return { availableCredit, redeem };
}
