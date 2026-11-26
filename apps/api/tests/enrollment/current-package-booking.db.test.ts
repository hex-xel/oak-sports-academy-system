import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { SchedulingDraftReceipt } from "@oak/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { paidSchedulingFixture, schedulingFixture } from "../scheduling/helpers.js";
import { attendanceSource, attendanceInput, ownAttendanceResult } from "../attendance/helpers.js";
import { medicalRedemptionFixture } from "./medical-redemption-foundation.helpers.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";
import { markAttendance } from "../../src/modules/attendance/attendance.service.js";
import { createTrainingDraft, replaceTrainingDraft, publishTrainingSession, listSchedulingCandidates } from "../../src/modules/scheduling/scheduling.service.js";

const fixture = createSecurityDatabase(); const renewal = renewalFoundationFixture(fixture);
const admin = <T>(run: (tx: Prisma.TransactionClient) => Promise<T>) => fixture.asUser(fixture.actor.id, run);
const op = () => { const id = randomUUID(); fixture.ownSchedulingRecord("scheduling_operations", id); return id; };
function own(row: SchedulingDraftReceipt) {
  fixture.ownSchedulingRecord("group_training_sessions", row.targetId); fixture.ownSchedulingRecord("schedule_revisions", row.revisionId);
  row.assignmentIds.forEach(id => fixture.ownSchedulingRecord("session_assignments", id)); return row;
}
const draft = async (input: unknown) => own(await admin(tx => createTrainingDraft(tx, input)));
function nextDay(weekday: number, hour = 1): Date {
  const day = new Date(Date.now() + 86_400_000); day.setUTCHours(hour, 0, 0, 0);
  while (day.getUTCDay() !== weekday) day.setUTCDate(day.getUTCDate() + 1);
  return day;
}
async function activate(grantId: string, frequency: 2 | 3 = 3, availability: "weekday" | "weekend" = "weekday") {
  const source = await renewal.sourceForGrant(grantId);
  return fixture.admin.$transaction(async tx => {
    const quote = await renewal.quote(tx, source, { frequency, availability });
    const payment = await renewal.claim(tx, quote); return renewal.activate(tx, source, quote, payment);
  });
}

describe("current-only booking and immutable cross-cycle history", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());

  it("uses renewed preferences and grant for new holds without changing the original paid choices", async () => {
    const seed = await paidSchedulingFixture(fixture, 3); const activated = await activate(seed.aliceGrant.id, 3, "weekend");
    const weekend = await draft({ ...seed.input, startsAt: nextDay(6).toISOString(), operationId: op(), studentIds: [] });
    const candidates = await admin(tx => listSchedulingCandidates(tx, { sessionId: weekend.targetId, limit: 50 }));
    expect(candidates.items.find(row => row.studentId === fixture.alice.id)?.eligible).toBe(true);
    expect(candidates.items.find(row => row.studentId === fixture.bob.id)).toMatchObject({ eligible: false, reason: "PREFERENCE" });
    const held = own(await admin(tx => replaceTrainingDraft(tx, weekend.targetId, { ...seed.input, startsAt: nextDay(6).toISOString(),
      operationId: op(), expectedVersion: 1, studentIds: [fixture.alice.id] })));
    expect((await fixture.admin.sessionAssignment.findUniqueOrThrow({ where: { id: held.assignmentIds[0]! } })).entitlementId).toBe(activated.next);
    const old = await fixture.admin.enrollmentCheckout.findUniqueOrThrow({ where: { id: (await renewal.sourceForGrant(seed.aliceGrant.id)).checkoutId } });
    expect(old.availability).toBe("weekday"); expect(old.frequency).toBe(2);
    await expect(draft({ ...seed.input, startsAt: nextDay(1).toISOString(), operationId: op(), studentIds: [fixture.alice.id] })).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
  });

  it("does not rewrite stale Draft assignment sources or publish them against a different package", async () => {
    const seed = await paidSchedulingFixture(fixture, 3); const startsAt = nextDay(1).toISOString();
    const saved = await draft({ ...seed.input, startsAt, operationId: op() }); await activate(seed.aliceGrant.id);
    const before = await fixture.admin.sessionAssignment.findMany({ where: { sessionId: saved.targetId }, orderBy: { id: "asc" } });
    const operations = await fixture.admin.schedulingOperation.count();
    await expect(admin(tx => replaceTrainingDraft(tx, saved.targetId, { ...seed.input, startsAt, expectedVersion: 1, operationId: op() }))).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    await expect(admin(tx => publishTrainingSession(tx, saved.targetId, { expectedVersion: 1, operationId: op(), confirmed: true }))).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    expect(await fixture.admin.sessionAssignment.findMany({ where: { sessionId: saved.targetId }, orderBy: { id: "asc" } })).toEqual(before);
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id: saved.targetId } })).version).toBe(1);
    expect(await fixture.admin.schedulingOperation.count()).toBe(operations);
  });

  it.each([2, 3] as const)("retains old weekly classes when the renewed frequency is %i", async frequency => {
    const seed = await paidSchedulingFixture(fixture, 3); const monday = nextDay(1);
    for (let index = 0; index < 2; index++) {
      const startsAt = new Date(monday.getTime() + index * 3 * 3_600_000);
      const session = await fixture.admin.groupTrainingSession.create({ data: { id: seed.owned("group_training_sessions"),
        ageBandId: seed.band.id, ageBandVersion: 1, coachId: seed.coach.id, areaId: seed.area.id, studentType: "NEW_WHITE_BELT",
        startsAt, endsAt: new Date(startsAt.getTime() + 90 * 60_000), state: "PUBLISHED", publishedAt: new Date(),
        displaySnapshot: { coachName: "Synthetic Coach", areaName: "Synthetic Area" }, createdById: fixture.actor.id, updatedById: fixture.actor.id } });
      await fixture.admin.sessionAssignment.create({ data: { id: seed.owned("session_assignments"), sessionId: session.id,
        studentId: fixture.alice.id, entitlementId: seed.aliceGrant.id, eligibilitySnapshot: {}, publishedAt: new Date(), createdById: fixture.actor.id } });
    }
    const activated = await activate(seed.aliceGrant.id, frequency);
    const input = { ...seed.input, startsAt: new Date(monday.getTime() + 6 * 3_600_000).toISOString(), operationId: op(), studentIds: [fixture.alice.id] };
    if (frequency === 2) await expect(draft(input)).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    else {
      const third = await draft(input);
      expect((await fixture.admin.sessionAssignment.findUniqueOrThrow({ where: { id: third.assignmentIds[0]! } })).entitlementId).toBe(activated.next);
      await expect(draft({ ...input, startsAt: new Date(monday.getTime() + 9 * 3_600_000).toISOString(), operationId: op() })).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    }
    expect(await fixture.admin.sessionAssignment.count({ where: { entitlementId: seed.aliceGrant.id, state: "ACTIVE", session: { state: "PUBLISHED" } } })).toBe(2);
  });

  it("keeps started old classes fixed in recommendation inputs and late attendance in the original ledger", async () => {
    const seed = await attendanceSource(fixture); const activated = await activate(seed.aliceGrant.id);
    const date = new Date(seed.session.startsAt.getTime() + 8 * 3_600_000); date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
    const week = date.toISOString().slice(0, 10);
    const rows = await admin(tx => tx.$queryRaw<Array<{ outcome: string; details: { slots: Array<{ id: string; fixed: boolean }> } }>>`SELECT * FROM public.oak_schedule_recommendation_inputs(${fixture.alice.id}::uuid,${week}::date)`);
    expect(rows[0]?.outcome).toBe("OK"); expect(rows[0]?.details.slots).toContainEqual(expect.objectContaining({ id: seed.session.id, fixed: true }));
    const receipt = ownAttendanceResult(fixture, await admin(tx => markAttendance(tx, seed.session.id,
      attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }]))));
    expect(receipt.changes[0]?.balance).toMatchObject({ totalSessions: 10, usedSessions: 1 });
    expect((await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: activated.next } })).usedSessions).toBe(0);
    expect((await fixture.admin.enrollmentCurrentPackage.findUniqueOrThrow({ where: { enrollmentId: seed.aliceGrant.enrollmentId } })).entitlementId).toBe(activated.next);
    expect((await fixture.admin.sessionAssignment.findUniqueOrThrow({ where: { id: seed.alice.id } })).entitlementId).toBe(seed.aliceGrant.id);
  });

  it("keeps an expired predecessor’s late attendance in its original ledger", async () => {
    const day = 86_400_000;
    const seed = await schedulingFixture(fixture, {
      confirmationAt: new Date(Date.now() - 60 * day),
      sessionAt: new Date(Date.now() - 45 * day),
    });
    expect(seed.aliceGrant.endsAt.getTime()).toBeLessThan(Date.now());
    const activated = await activate(seed.aliceGrant.id);
    const receipt = ownAttendanceResult(fixture, await admin(tx => markAttendance(tx, seed.session.id,
      attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }]))));
    expect(receipt.changes[0]?.balance).toMatchObject({ totalSessions: 10, usedSessions: 1 });
    expect(await fixture.admin.packageSessionEntry.findMany({
      where: { entitlementId: { in: [seed.aliceGrant.id, activated.next] } },
      select: { entitlementId: true, delta: true },
    })).toEqual([{ entitlementId: seed.aliceGrant.id, delta: 1 }]);
    expect((await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: activated.next } })).usedSessions).toBe(0);
    expect((await fixture.admin.enrollmentCurrentPackage.findUniqueOrThrow({ where: { enrollmentId: seed.aliceGrant.enrollmentId } })).entitlementId).toBe(activated.next);
    expect((await fixture.admin.sessionAssignment.findUniqueOrThrow({ where: { id: seed.alice.id } })).entitlementId).toBe(seed.aliceGrant.id);
    ownAttendanceResult(fixture, await admin(tx => markAttendance(tx, seed.session.id,
      attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 1,
        mark: "Unmarked", correctionReason: "Synthetic mistaken predecessor attendance" }]))));
    const entries = await fixture.admin.packageSessionEntry.findMany({
      where: { entitlementId: { in: [seed.aliceGrant.id, activated.next] } },
      orderBy: { delta: "desc" },
      select: { entitlementId: true, delta: true },
    });
    expect(entries).toEqual([
      { entitlementId: seed.aliceGrant.id, delta: 1 },
      { entitlementId: seed.aliceGrant.id, delta: -1 },
    ]);
    expect((await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.aliceGrant.id } })).usedSessions).toBe(0);
    expect((await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: activated.next } })).usedSessions).toBe(0);
    expect((await fixture.admin.enrollmentCurrentPackage.findUniqueOrThrow({ where: { enrollmentId: seed.aliceGrant.enrollmentId } })).entitlementId).toBe(activated.next);
  });

  it("assigns an eleven-session medical-credit package without adopting old reservations", async () => {
    const seed = await attendanceSource(fixture); const source = await renewal.sourceForGrant(seed.aliceGrant.id);
    const birth = new Date(); birth.setUTCFullYear(birth.getUTCFullYear() - 8);
    await fixture.admin.studentProfile.create({ data: { applicationId: (await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { id: source.enrollmentId } })).applicationId,
      firstName: "Synthetic", surname: "Fixture", gender: "female", dateOfBirth: birth, ageAtSubmission: 8, mobile: "9171234567",
      houseAndLot: "Synthetic", barangay: "Synthetic", municipality: "Taguig", province: "Metro Manila", validIdType: "school-id",
      guardianName: "Synthetic Guardian", guardianRelationship: "parent", guardianOccupation: "Synthetic", guardianContact: "9171234567" } });
    const activated = await fixture.admin.$transaction(async tx => {
      const credit = await medicalRedemptionFixture(fixture).availableCredit(tx, seed);
      const quote = await renewal.quote(tx, source, { availability: "weekday" }); const payment = await renewal.claim(tx, quote);
      const result = await renewal.activate(tx, source, quote, payment, 1);
      await medicalRedemptionFixture(fixture).redeem(tx, credit, result, source.enrollmentId); return result;
    });
    const current = await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: activated.next } });
    for (const resource of [{ coachId: seed.coach.id }, { areaId: seed.area.id }]) {
      await fixture.admin.schedulingAvailability.create({ data: { ...resource, id: seed.owned("scheduling_availability"),
        startsAt: current.startsAt, endsAt: current.endsAt, createdById: fixture.actor.id } });
    }
    const held = await draft({ operationId: op(), startsAt: nextDay(1).toISOString(), ageBandId: seed.band.id,
      coachId: seed.coach.id, areaId: seed.area.id, studentType: "newly-white-belt", capacity: 10, studentIds: [fixture.alice.id] });
    expect(current.totalSessions).toBe(11);
    expect((await fixture.admin.sessionAssignment.findUniqueOrThrow({ where: { id: held.assignmentIds[0]! } })).entitlementId).toBe(current.id);
    expect((await fixture.admin.sessionAssignment.findUniqueOrThrow({ where: { id: seed.alice.id } })).entitlementId).toBe(source.grantId);
  });

  it("takes the shared Student gate before writing a new reservation", async () => {
    const seed = await paidSchedulingFixture(fixture, 3); const count = await fixture.admin.groupTrainingSession.count();
    await fixture.admin.$transaction(async held => {
      await held.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`renewal-student:${fixture.alice.id}`}::text,0))`;
      await expect(admin(async tx => {
        await tx.$executeRaw`SET LOCAL lock_timeout='100ms'`;
        return createTrainingDraft(tx, { ...seed.input, startsAt: nextDay(1).toISOString(), operationId: op(), studentIds: [fixture.alice.id] });
      })).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    });
    expect(await fixture.admin.groupTrainingSession.count()).toBe(count);
  });

  it("uses an Experienced renewal's new program instead of its original mixed-program checkout", async () => {
    const source = await renewal.source(true);
    const current = await fixture.admin.$transaction(async tx => {
      const quote = await renewal.quote(tx, source, { availability: "weekday", program: "poomsae" });
      const payment = await renewal.claim(tx, quote); return renewal.activate(tx, source, quote, payment);
    });
    const birthday = new Date(); birthday.setUTCFullYear(birthday.getUTCFullYear() - 8);
    const enrollment = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { id: source.enrollmentId } });
    await fixture.admin.studentProfile.create({ data: { applicationId: enrollment.applicationId, firstName: "Synthetic", surname: "Experienced",
      gender: "female", dateOfBirth: birthday, ageAtSubmission: 8, mobile: "9171234567", houseAndLot: "Synthetic", barangay: "Synthetic",
      municipality: "Taguig", province: "Metro Manila", validIdType: "school-id", guardianName: "Synthetic Guardian", guardianRelationship: "parent",
      guardianOccupation: "Synthetic", guardianContact: "9171234567" } });
    const band = randomUUID(), coach = randomUUID(), area = randomUUID();
    fixture.ownSchedulingRecord("scheduling_age_bands", band); fixture.ownSchedulingRecord("scheduling_coaches", coach); fixture.ownSchedulingRecord("training_areas", area);
    await fixture.admin.schedulingAgeBand.create({ data: { id: band, code: "AGE_6_10", minAge: 6, maxAge: 10 } });
    await fixture.admin.schedulingCoach.create({ data: { id: coach, displayName: "Synthetic Coach", createdById: fixture.actor.id } });
    await fixture.admin.trainingArea.create({ data: { id: area, displayName: "Synthetic Area", createdById: fixture.actor.id } });
    const grant = await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: current.next } });
    for (const resource of [{ coachId: coach }, { areaId: area }]) {
      const id = randomUUID(); fixture.ownSchedulingRecord("scheduling_availability", id);
      await fixture.admin.schedulingAvailability.create({ data: { id, ...resource, startsAt: grant.startsAt, endsAt: grant.endsAt, createdById: fixture.actor.id } });
    }
    const input = { startsAt: nextDay(1).toISOString(), ageBandId: band, coachId: coach, areaId: area,
      studentType: "experienced", capacity: 10, studentIds: [fixture.alice.id] };
    await expect(draft({ ...input, operationId: op(), program: "mixed" })).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    const held = await draft({ ...input, operationId: op(), program: "poomsae" });
    expect((await fixture.admin.sessionAssignment.findUniqueOrThrow({ where: { id: held.assignmentIds[0]! } })).entitlementId).toBe(current.next);
    expect((await fixture.admin.enrollmentCheckout.findUniqueOrThrow({ where: { id: source.checkoutId } })).program).toBe("mixed");
  });

  it("keeps the arbitrary-Student paid source private even for an authenticated runtime Admin", async () => {
    await expect(admin(tx => tx.$queryRaw`SELECT * FROM public.oak_schedule_paid_source(${fixture.alice.id}::uuid)`)).rejects.toThrow();
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`SELECT * FROM public.oak_schedule_recommendation_inputs(${fixture.bob.id}::uuid,CURRENT_DATE)`)).rejects.toThrow();
  });
});
