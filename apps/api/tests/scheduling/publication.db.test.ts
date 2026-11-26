import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { SchedulingDraftReceipt, SchedulingPublicationReceipt } from "@oak/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "./helpers.js";
import { createTrainingDraft, publishTrainingSession } from "../../src/modules/scheduling/scheduling.service.js";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";

const fixture = createSecurityDatabase({ concurrency: true });
const admin = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => fixture.asUser(fixture.actor.id, work);
function operation() { const id = randomUUID(); fixture.ownSchedulingRecord("scheduling_operations", id); return id; }
function own(receipt: SchedulingDraftReceipt | SchedulingPublicationReceipt) {
  fixture.ownSchedulingRecord("group_training_sessions", receipt.targetId);
  fixture.ownSchedulingRecord("schedule_revisions", receipt.revisionId);
  receipt.assignmentIds.forEach(id => fixture.ownSchedulingRecord("session_assignments", id));
  if (receipt.status === "Published") receipt.eventIds.forEach(id => fixture.ownSchedulingRecord("schedule_recipient_events", id));
  return receipt;
}
async function ready(count = 3) {
  const seed = await schedulingFixture(fixture);
  await fixture.admin.groupTrainingSession.update({ where: { id: seed.session.id }, data: {
    state: "CANCELLED", version: 2, cancelledAt: new Date(), cancellationReason: "Synthetic baseline cancellation",
  } });
  const thirdId = randomUUID(); const thirdEmail = `${thirdId}@example.test`;
  fixture.ownCreatedUser(thirdId, thirdEmail);
  const template = await fixture.admin.user.findUniqueOrThrow({ where: { id: fixture.alice.id } });
  await fixture.admin.user.create({ data: { ...template, id: thirdId, email: thirdEmail, displayName: "Synthetic Third" } });
  const source = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { userId: fixture.alice.id }, include: { payment: { include: { checkout: true } } } });
  const checkout = source.payment.checkout;
  const application = await fixture.admin.registrationApplication.create({ data: { userId: thirdId, studentType: "NEW_WHITE_BELT",
    stage: "SUBMITTED", status: "APPROVED", startOperationId: randomUUID(), submitOperationId: randomUUID(),
    submissionHash: "e".repeat(64), submittedAt: new Date(), approvedAt: new Date(),
  } });
  const thirdCheckout = await fixture.admin.enrollmentCheckout.create({ data: { userId: thirdId, applicationId: application.id,
    offerId: checkout.offerId, offerVersion: checkout.offerVersion, offerCode: checkout.offerCode, studentType: checkout.studentType,
    amountDueCentavos: checkout.amountDueCentavos, includesUniform: checkout.includesUniform, paidSessions: 8, bonusSessions: 2,
    classMinutes: 90, frequency: 2, availability: "weekday", operationId: randomUUID(), payloadHash: "f".repeat(64),
    destinationSnapshot: { mode: "synthetic", gcash: { payeeName: "Synthetic", assetVersion: "a".repeat(64) }, qrPh: { payeeName: "Synthetic", assetVersion: "b".repeat(64) } },
  } });
  const payment = await fixture.admin.enrollmentPayment.create({ data: { userId: thirdId, checkoutId: thirdCheckout.id,
    amountSentCentavos: checkout.amountDueCentavos, method: "GCASH", reference: thirdId, canonicalReference: thirdId.toUpperCase(), operationId: randomUUID(), payloadHash: "a".repeat(64),
  } });
  await fixture.admin.enrollmentPayment.update({ where: { id: payment.id }, data: { status: "CONFIRMED", version: 2,
    decisionOperationId: randomUUID(), decisionHash: "b".repeat(64), decidedBy: fixture.actor.id, decidedAt: seed.aliceGrant.startsAt,
  } });
  const enrolled = await fixture.admin.studentEnrollment.create({ data: { userId: thirdId, applicationId: application.id, paymentId: payment.id } });
  await fixture.admin.packageEntitlement.create({ data: { userId: thirdId, enrollmentId: enrolled.id, startsAt: seed.aliceGrant.startsAt, endsAt: seed.aliceGrant.endsAt } });
  const studentIds = [fixture.alice.id, fixture.bob.id, thirdId];
  for (const userId of studentIds) {
    const enrollment = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { userId } });
    const birth = new Date(seed.session.startsAt); birth.setUTCFullYear(birth.getUTCFullYear() - 8);
    await fixture.admin.studentProfile.create({ data: { applicationId: enrollment.applicationId, firstName: "Synthetic", surname: "Fixture",
      gender: "female", dateOfBirth: birth, ageAtSubmission: 8, mobile: "9171234567", houseAndLot: "Synthetic", barangay: "Synthetic",
      municipality: "Taguig", province: "Metro Manila", validIdType: "school-id", guardianName: "Synthetic Guardian",
      guardianRelationship: "parent", guardianOccupation: "Synthetic", guardianContact: "9171234567",
    } });
  }
  for (const resource of [{ coachId: seed.coach.id }, { areaId: seed.area.id }]) await fixture.admin.schedulingAvailability.create({ data: {
    ...resource, id: seed.owned("scheduling_availability"), startsAt: seed.session.startsAt, endsAt: seed.session.endsAt, createdById: fixture.actor.id,
  } });
  const draft = await admin(tx => createTrainingDraft(tx, { operationId: operation(), startsAt: seed.session.startsAt.toISOString(),
    ageBandId: seed.band.id, coachId: seed.coach.id, areaId: seed.area.id, studentType: "newly-white-belt", capacity: 10, studentIds: studentIds.slice(0, count),
  })); own(draft);
  const input = { operationId: operation(), expectedVersion: draft.version, confirmed: true };
  return { ...seed, draft, input, thirdId, studentIds };
}
async function publish(id: string, input: unknown) {
  const receipt = await admin(tx => publishTrainingSession(tx, id, input)); own(receipt); return receipt;
}

describe("explicit atomic future Group publication", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());

  it("publishes three eligible Students and creates exactly one private own event each", async () => {
    const seed = await ready(); const receipt = await publish(seed.draft.targetId, seed.input);
    expect(receipt.status).toBe("Published"); expect(receipt.version).toBe(2); expect(receipt.eventIds).toHaveLength(3);
    expect(await fixture.admin.auditLog.count({ where: { action: "SCHEDULE_PUBLISHED" } })).toBe(1);
    expect(verifyAuditChain(await fixture.admin.auditLog.findMany()).valid).toBe(true);
    const events = await fixture.admin.scheduleRecipientEvent.findMany({ where: { revisionId: receipt.revisionId } });
    expect(events.map(row => row.recipientId).sort()).toEqual([...seed.studentIds].sort());
    for (const user of [fixture.alice, fixture.bob]) await fixture.asUser(user.id, async tx => {
      const ownEvents = await tx.scheduleRecipientEvent.findMany({ where: { sessionId: receipt.targetId } });
      expect(ownEvents).toHaveLength(1); expect(ownEvents[0]?.recipientId).toBe(user.id);
      expect(ownEvents[0]?.afterSnapshot).toMatchObject({ status: "Published", timezone: "Asia/Manila", revisionId: receipt.revisionId });
      expect(JSON.stringify(ownEvents[0]?.afterSnapshot)).not.toContain(seed.thirdId);
      expect(await tx.sessionAssignment.count({ where: { sessionId: receipt.targetId } })).toBe(1);
    });
    expect(await fixture.admin.packageEntitlement.findUnique({ where: { id: seed.aliceGrant.id } })).toEqual(seed.aliceGrant);
  });

  it("replays one operation after later profile rename without new audit/revision/events", async () => {
    const seed = await ready(); const first = await publish(seed.draft.targetId, seed.input);
    await fixture.admin.schedulingCoach.update({ where: { id: seed.coach.id }, data: { displayName: "Synthetic renamed", version: 2 } });
    expect(await publish(seed.draft.targetId, seed.input)).toEqual(first);
    await expect(publish(seed.draft.targetId, { ...seed.input, expectedVersion: 2 })).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    await expect(publish(seed.draft.targetId, { ...seed.input, operationId: operation() })).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    expect(await fixture.admin.scheduleRecipientEvent.count({ where: { revisionId: first.revisionId } })).toBe(3);
    expect(await fixture.admin.auditLog.count({ where: { action: "SCHEDULE_PUBLISHED" } })).toBe(1);
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id: first.targetId } })).displaySnapshot).toMatchObject({ coachName: seed.coach.displayName });
  });

  it("refuses undersized publication and rechecks a suspended roster member", async () => {
    const seed = await ready(2);
    await expect(publish(seed.draft.targetId, seed.input)).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    expect(await fixture.admin.auditLog.count({ where: { action: "SCHEDULE_PUBLISHED" } })).toBe(0);
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id: seed.draft.targetId } })).state).toBe("DRAFT");
    // A privileged structural third seat simulates an earlier preview; publication still rechecks current sources.
    const grant = await fixture.admin.packageEntitlement.findFirstOrThrow({ where: { userId: seed.thirdId } });
    await fixture.admin.sessionAssignment.create({ data: { id: seed.owned("session_assignments"), sessionId: seed.draft.targetId,
      studentId: seed.thirdId, entitlementId: grant.id, eligibilitySnapshot: {}, createdById: fixture.actor.id,
    } });
    await fixture.admin.user.update({ where: { id: seed.thirdId }, data: { status: "SUSPENDED" } });
    await expect(publish(seed.draft.targetId, seed.input)).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    expect(await fixture.admin.scheduleRecipientEvent.count({ where: { sessionId: seed.draft.targetId } })).toBe(0);
  });

  it("rolls publication, seat visibility, revision, receipt, audit and events back together", async () => {
    const seed = await ready();
    await expect(admin(async tx => { own(await publishTrainingSession(tx, seed.draft.targetId, seed.input)); throw new Error("Synthetic rollback"); })).rejects.toThrow("Synthetic rollback");
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id: seed.draft.targetId } })).state).toBe("DRAFT");
    expect(await fixture.admin.schedulingOperation.findUnique({ where: { operationId: seed.input.operationId } })).toBeNull();
    expect(await fixture.admin.scheduleRecipientEvent.count({ where: { sessionId: seed.draft.targetId } })).toBe(0);
    expect(await fixture.admin.auditLog.count({ where: { action: "SCHEDULE_PUBLISHED" } })).toBe(0);
    expect((await publish(seed.draft.targetId, seed.input)).status).toBe("Published");
  });

  it("serializes same-operation publications without duplicate recipient events", async () => {
    const seed = await ready(); const pair = await Promise.all([publish(seed.draft.targetId, seed.input), publish(seed.draft.targetId, seed.input)]);
    expect(pair[0]).toEqual(pair[1]);
    expect(await fixture.admin.scheduleRecipientEvent.count({ where: { sessionId: seed.draft.targetId } })).toBe(3);
    expect(await fixture.admin.auditLog.count({ where: { action: "SCHEDULE_PUBLISHED" } })).toBe(1);
  });

  it("allows only one winner for competing publication operations at the same version", async () => {
    const seed = await ready();
    const results = await Promise.allSettled([publish(seed.draft.targetId, seed.input),
      publish(seed.draft.targetId, { ...seed.input, operationId: operation() })]);
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(results.find(row => row.status === "rejected")).toMatchObject({ reason: { code: "SCHEDULE_CONFLICT" } });
    expect(await fixture.admin.scheduleRecipientEvent.count({ where: { sessionId: seed.draft.targetId } })).toBe(3);
    expect(await fixture.admin.auditLog.count({ where: { action: "SCHEDULE_PUBLISHED" } })).toBe(1);
  });

  it("denies Student/unscoped/direct writes and requires explicit versioned confirmation", async () => {
    const seed = await ready();
    await expect(fixture.asUser(fixture.alice.id, tx => publishTrainingSession(tx, seed.draft.targetId, seed.input))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.oak_schedule_publish(${seed.draft.targetId}::uuid,${seed.input.operationId}::uuid,1,true)`).rejects.toThrow();
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`SELECT * FROM public.oak_schedule_publish(${seed.draft.targetId}::uuid,${seed.input.operationId}::uuid,1,true)`)).rejects.toThrow();
    await expect(publish(seed.draft.targetId, { ...seed.input, confirmed: false })).rejects.toThrow();
    const rows = await admin(tx => tx.$queryRaw<Array<{ outcome: string }>>`SELECT * FROM public.oak_schedule_publish(${seed.draft.targetId}::uuid,${seed.input.operationId}::uuid,1,false)`);
    expect(rows[0]?.outcome).toBe("INVALID");
    expect(await fixture.admin.scheduleRecipientEvent.count({ where: { sessionId: seed.draft.targetId } })).toBe(0);
  });
});
