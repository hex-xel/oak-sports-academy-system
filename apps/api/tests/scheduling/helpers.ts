import { randomUUID } from "node:crypto";
import type { createSecurityDatabase } from "../helpers/db.js";
import { enrollmentFixture } from "../enrollment/helpers.js";
import type { SchedulingTable } from "../../scripts/helpers/scheduling-security.js";

/**
 * Seed owned structural foundation records using the privileged disposable fixture only.
 * @param fixture Connected/reset marked local fixture, never a development database client.
 * @param clock Optional synthetic confirmation/session instants for real paid-boundary tests.
 * @returns Two same-type paid owners, resources, a published structural row and two own assignments.
 * @throws On any ownership/constraint violation. No runtime scheduling/publication API is exercised.
 * @remarks Direct structural fixtures are not evidence of minimum-roster/eligibility business enforcement.
 */
export async function schedulingFixture(fixture: ReturnType<typeof createSecurityDatabase>, clock: { confirmationAt?: Date; sessionAt?: Date } = {}) {
  const owned = (table: SchedulingTable) => { const id = randomUUID(); fixture.ownSchedulingRecord(table, id); return id; };
  const first = await enrollmentFixture(fixture, fixture.alice.id);
  const secondApplication = await fixture.admin.registrationApplication.create({ data: {
    userId: fixture.bob.id, studentType: "NEW_WHITE_BELT", stage: "SUBMITTED", status: "APPROVED",
    startOperationId: randomUUID(), submitOperationId: randomUUID(), submissionHash: "b".repeat(64), submittedAt: new Date(), approvedAt: new Date(),
  } });
  const secondCheckout = await fixture.admin.enrollmentCheckout.create({ data: {
    userId: fixture.bob.id, applicationId: secondApplication.id, offerId: first.offer.id, offerVersion: 1,
    offerCode: "MODULE_1_GROUP", studentType: "NEW_WHITE_BELT", amountDueCentavos: 649900, includesUniform: true,
    paidSessions: 8, bonusSessions: 2, classMinutes: 90, frequency: 2, availability: "weekday",
    destinationSnapshot: { mode: "synthetic", gcash: { payeeName: "Synthetic fixture", assetVersion: "a".repeat(64) },
      qrPh: { payeeName: "Synthetic fixture", assetVersion: "b".repeat(64) } }, operationId: randomUUID(), payloadHash: "b".repeat(64),
  } });
  async function grant(userId: string, applicationId: string, checkoutId: string) {
    const now = clock.confirmationAt ?? new Date();
    const payment = await fixture.admin.enrollmentPayment.create({ data: { userId, checkoutId, amountSentCentavos: 649900,
      method: "GCASH", reference: userId, canonicalReference: userId.toUpperCase(), operationId: randomUUID(), payloadHash: "c".repeat(64) } });
    await fixture.admin.enrollmentPayment.update({ where: { id: payment.id }, data: { status: "CONFIRMED", version: 2,
      decisionOperationId: randomUUID(), decisionHash: "d".repeat(64), decidedBy: fixture.actor.id, decidedAt: now } });
    const enrollment = await fixture.admin.studentEnrollment.create({ data: { userId, applicationId, paymentId: payment.id } });
    const ends = await fixture.admin.$queryRaw<Array<{ end: Date }>>`SELECT public.oak_package_month_end(${now}::timestamptz) AS end`;
    return fixture.admin.packageEntitlement.create({ data: { userId, enrollmentId: enrollment.id, startsAt: now, endsAt: ends[0]!.end } });
  }
  const aliceGrant = await grant(fixture.alice.id, first.application.id, first.checkout.id);
  const bobGrant = await grant(fixture.bob.id, secondApplication.id, secondCheckout.id);
  const band = await fixture.admin.schedulingAgeBand.create({ data: { id: owned("scheduling_age_bands"), code: "AGE_6_10", minAge: 6, maxAge: 10 } });
  const coach = await fixture.admin.schedulingCoach.create({ data: { id: owned("scheduling_coaches"), displayName: "Synthetic Coach", createdById: fixture.actor.id } });
  const area = await fixture.admin.trainingArea.create({ data: { id: owned("training_areas"), displayName: "Synthetic Area", createdById: fixture.actor.id } });
  const starts = clock.sessionAt ? new Date(clock.sessionAt) : new Date(Date.now() + 7 * 86_400_000);
  if (!clock.sessionAt) {
    starts.setUTCHours(1, 0, 0, 0);
    while ([0, 6].includes(starts.getUTCDay())) starts.setUTCDate(starts.getUTCDate() + 1);
  }
  const session = await fixture.admin.groupTrainingSession.create({ data: { id: owned("group_training_sessions"),
    ageBandId: band.id, ageBandVersion: 1, coachId: coach.id, areaId: area.id, studentType: "NEW_WHITE_BELT",
    startsAt: starts, endsAt: new Date(starts.getTime() + 90 * 60_000), state: "PUBLISHED", publishedAt: new Date(),
    displaySnapshot: { coachName: coach.displayName, areaName: area.displayName }, createdById: fixture.actor.id, updatedById: fixture.actor.id } });
  const alice = await fixture.admin.sessionAssignment.create({ data: { id: owned("session_assignments"), sessionId: session.id,
    studentId: fixture.alice.id, entitlementId: aliceGrant.id, eligibilitySnapshot: { age: 7, bandVersion: 1 },
    publishedAt: new Date(), createdById: fixture.actor.id } });
  const bob = await fixture.admin.sessionAssignment.create({ data: { id: owned("session_assignments"), sessionId: session.id,
    studentId: fixture.bob.id, entitlementId: bobGrant.id, eligibilitySnapshot: { age: 8, bandVersion: 1 },
    publishedAt: new Date(), createdById: fixture.actor.id } });
  const operation = await fixture.admin.schedulingOperation.create({ data: { operationId: owned("scheduling_operations"), actorId: fixture.actor.id,
    kind: "PUBLISH", targetId: session.id, requestHash: "a".repeat(64), resultSnapshot: { version: 1 } } });
  const revision = await fixture.admin.scheduleRevision.create({ data: { id: owned("schedule_revisions"), sessionId: session.id, version: 1,
    actorId: fixture.actor.id, operationId: operation.operationId, afterSnapshot: { roster: [fixture.alice.id, fixture.bob.id] } } });
  const event = await fixture.admin.scheduleRecipientEvent.create({ data: { id: owned("schedule_recipient_events"), recipientId: fixture.alice.id,
    assignmentId: alice.id, sessionId: session.id, revisionId: revision.id, kind: "ASSIGNED", afterSnapshot: {
      id: session.id, assignmentId: alice.id, revisionId: revision.id, version: 1, trainingKind: "module-1-group", program: null,
      coachName: coach.displayName, areaName: area.displayName, startsAt: session.startsAt.toISOString(), endsAt: session.endsAt.toISOString(),
      timezone: "Asia/Manila", status: "Published", cancellationReason: null,
    } } });
  return { owned, band, coach, area, session, alice, bob, aliceGrant, bobGrant, operation, revision, event };
}

/**
 * Prepare 2–11 explicitly owned paid Students and dated resources for adversarial runtime tests.
 * @param fixture Guarded disposable fixture. @param count Bounded synthetic roster size.
 * @param clock Synthetic future paid/session instants; checkouts retain their real immutable weekday preference.
 * @returns Resources, paid identities, private profiles and strict Draft choices; no Draft is created yet.
 * @throws On invalid count/ownership or SQL constraints. Uses privileged setup only; no provider calls.
 */
export async function paidSchedulingFixture(fixture: ReturnType<typeof createSecurityDatabase>, count = 3,
  clock: { confirmationAt?: Date; sessionAt?: Date } = {}) {
  if (!Number.isInteger(count) || count < 2 || count > 11) throw new Error("Synthetic roster count refused.");
  const seed = await schedulingFixture(fixture, clock);
  await fixture.admin.groupTrainingSession.update({ where: { id: seed.session.id }, data: {
    state: "CANCELLED", version: 2, cancelledAt: new Date(), cancellationReason: "Synthetic baseline cancellation",
  } });
  const template = await fixture.admin.user.findUniqueOrThrow({ where: { id: fixture.alice.id } });
  const source = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { userId: fixture.alice.id }, include: { payment: { include: { checkout: true } } } });
  const original = source.payment.checkout;
  const studentIds: string[] = [fixture.alice.id, fixture.bob.id];
  for (let index = 2; index < count; index++) {
    const id = randomUUID(); const email = `${id}@example.test`; fixture.ownCreatedUser(id, email);
    await fixture.admin.user.create({ data: { ...template, id, email, displayName: `Synthetic Student ${index}` } });
    const app = await fixture.admin.registrationApplication.create({ data: { userId: id, studentType: "NEW_WHITE_BELT", stage: "SUBMITTED", status: "APPROVED",
      startOperationId: randomUUID(), submitOperationId: randomUUID(), submissionHash: "a".repeat(64), submittedAt: new Date(), approvedAt: new Date(),
    } });
    const checkout = await fixture.admin.enrollmentCheckout.create({ data: { userId: id, applicationId: app.id, offerId: original.offerId,
      offerVersion: 1, offerCode: "MODULE_1_GROUP", studentType: "NEW_WHITE_BELT", amountDueCentavos: 649900, includesUniform: true,
      paidSessions: 8, bonusSessions: 2, classMinutes: 90, frequency: 2, availability: "weekday", operationId: randomUUID(), payloadHash: "b".repeat(64),
      destinationSnapshot: { mode: "synthetic", gcash: { payeeName: "Synthetic", assetVersion: "a".repeat(64) }, qrPh: { payeeName: "Synthetic", assetVersion: "b".repeat(64) } },
    } });
    const payment = await fixture.admin.enrollmentPayment.create({ data: { userId: id, checkoutId: checkout.id, amountSentCentavos: 649900,
      method: "GCASH", reference: id, canonicalReference: id.toUpperCase(), operationId: randomUUID(), payloadHash: "c".repeat(64),
    } });
    await fixture.admin.enrollmentPayment.update({ where: { id: payment.id }, data: { status: "CONFIRMED", version: 2,
      decisionOperationId: randomUUID(), decisionHash: "d".repeat(64), decidedBy: fixture.actor.id, decidedAt: seed.aliceGrant.startsAt,
    } });
    const enrolled = await fixture.admin.studentEnrollment.create({ data: { userId: id, applicationId: app.id, paymentId: payment.id } });
    await fixture.admin.packageEntitlement.create({ data: { userId: id, enrollmentId: enrolled.id, startsAt: seed.aliceGrant.startsAt, endsAt: seed.aliceGrant.endsAt } });
    studentIds.push(id);
  }
  for (const userId of studentIds) {
    const enrollment = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { userId } });
    const birth = new Date(seed.session.startsAt); birth.setUTCFullYear(birth.getUTCFullYear() - 8);
    await fixture.admin.studentProfile.create({ data: { applicationId: enrollment.applicationId, firstName: "Synthetic", surname: "Fixture", gender: "female",
      dateOfBirth: birth, ageAtSubmission: 8, mobile: "9171234567", houseAndLot: "Synthetic", barangay: "Synthetic", municipality: "Taguig", province: "Metro Manila",
      validIdType: "school-id", guardianName: "Synthetic Guardian", guardianRelationship: "parent", guardianOccupation: "Synthetic", guardianContact: "9171234567",
    } });
  }
  for (const resource of [{ coachId: seed.coach.id }, { areaId: seed.area.id }]) await fixture.admin.schedulingAvailability.create({ data: {
    ...resource, id: seed.owned("scheduling_availability"), startsAt: new Date(seed.aliceGrant.startsAt.getTime() - 86_400_000),
    endsAt: new Date(seed.aliceGrant.endsAt.getTime() + 86_400_000), createdById: fixture.actor.id,
  } });
  return { ...seed, studentIds, input: { startsAt: seed.session.startsAt.toISOString(), ageBandId: seed.band.id,
    coachId: seed.coach.id, areaId: seed.area.id, studentType: "newly-white-belt" as const, capacity: 10, studentIds } };
}
