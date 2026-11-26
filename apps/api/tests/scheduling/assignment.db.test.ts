import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { SchedulingDraftReceipt } from "@oak/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { paidSchedulingFixture } from "./helpers.js";
import { createTrainingDraft, replaceTrainingDraft, publishTrainingSession, initializeSchedulingBands } from "../../src/modules/scheduling/scheduling.service.js";

const fixture = createSecurityDatabase({ concurrency: true });
const admin = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => fixture.asUser(fixture.actor.id, work);
function operation() { const id = randomUUID(); fixture.ownSchedulingRecord("scheduling_operations", id); return id; }
function own(row: SchedulingDraftReceipt) {
  fixture.ownSchedulingRecord("group_training_sessions", row.targetId); fixture.ownSchedulingRecord("schedule_revisions", row.revisionId);
  row.assignmentIds.forEach(id => fixture.ownSchedulingRecord("session_assignments", id)); return row;
}
async function create(input: unknown) { return own(await admin(tx => createTrainingDraft(tx, input))); }
async function replace(id: string, input: unknown) { return own(await admin(tx => replaceTrainingDraft(tx, id, input))); }

describe("scheduling adversarial boundaries and final-state concurrency", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());

  it("computes the age-band boundary on the Manila session date, ignoring submitted age", async () => {
    const seed = await paidSchedulingFixture(fixture, 2);
    const profile = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { userId: fixture.alice.id } });
    const birthday = new Date(seed.session.startsAt); birthday.setUTCFullYear(birthday.getUTCFullYear() - 6);
    await fixture.admin.studentProfile.update({ where: { applicationId: profile.applicationId }, data: { dateOfBirth: birthday } });
    const draft = await create({ ...seed.input, operationId: operation(), studentIds: [fixture.alice.id] });
    expect((await fixture.admin.sessionAssignment.findUniqueOrThrow({ where: { id: draft.assignmentIds[0]! } })).eligibilitySnapshot).toMatchObject({ age: 6 });
    birthday.setUTCDate(birthday.getUTCDate() + 1);
    await fixture.admin.studentProfile.update({ where: { applicationId: profile.applicationId }, data: { dateOfBirth: birthday } });
    await expect(replace(draft.targetId, { ...seed.input, operationId: operation(), expectedVersion: 1, studentIds: [fixture.alice.id] }))
      .rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id: draft.targetId } })).version).toBe(1);
  });

  it("handles a leap-day DOB across February28 and March1 of a non-leap year", async () => {
    let year = new Date().getUTCFullYear() + 1;
    while (year % 4 === 0 || [0, 6].includes(new Date(`${year}-02-28T01:00:00Z`).getUTCDay()) ||
      [0, 6].includes(new Date(`${year}-03-01T01:00:00Z`).getUTCDay())) year++;
    const seed = await paidSchedulingFixture(fixture, 2, { confirmationAt: new Date(`${year}-02-02T00:00:00Z`), sessionAt: new Date(`${year}-02-28T01:00:00Z`) });
    const catalog = await admin(tx => initializeSchedulingBands(tx, operation()));
    catalog.bands.forEach(row => fixture.ownSchedulingRecord("scheduling_age_bands", row.id));
    const adult = catalog.bands.find(row => row.code === "AGE_16_PLUS")!;
    const enrollment = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { userId: fixture.alice.id } });
    await fixture.admin.studentProfile.update({ where: { applicationId: enrollment.applicationId }, data: { dateOfBirth: new Date("2000-02-29T00:00:00Z") } });
    for (const [day, age] of [["02-28", year - 2001], ["03-01", year - 2000]] as const) {
      const row = await create({ ...seed.input, operationId: operation(), startsAt: `${year}-${day}T01:00:00.000Z`, ageBandId: adult.id, studentIds: [fixture.alice.id] });
      expect((await fixture.admin.sessionAssignment.findUniqueOrThrow({ where: { id: row.assignmentIds[0]! } })).eligibilitySnapshot).toMatchObject({ age });
    }
  });

  it("accepts the exact paid end boundary and rejects a one-millisecond overrun or early start", async () => {
    let year = new Date().getUTCFullYear() + 1;
    while ([0, 6].includes(new Date(`${year}-03-02T04:00:00Z`).getUTCDay())) year++;
    const seed = await paidSchedulingFixture(fixture, 2, { confirmationAt: new Date(`${year}-02-02T04:00:00Z`), sessionAt: new Date(`${year}-03-02T02:30:00Z`) });
    const first = await create({ ...seed.input, operationId: operation(), studentIds: [fixture.alice.id] });
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id: first.targetId } })).endsAt).toEqual(seed.aliceGrant.endsAt);
    await expect(replace(first.targetId, { ...seed.input, operationId: operation(), expectedVersion: 1,
      startsAt: new Date(seed.session.startsAt.getTime() + 1).toISOString(), studentIds: [fixture.alice.id] })).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    await expect(create({ ...seed.input, operationId: operation(), startsAt: new Date(seed.aliceGrant.startsAt.getTime() - 60_000).toISOString(), studentIds: [fixture.alice.id] }))
      .rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
  });

  it("resets q at Monday Manila midnight while rejecting a class occupying Sunday", async () => {
    const seed = await paidSchedulingFixture(fixture, 2); const friday = new Date(seed.session.startsAt);
    while (friday.getUTCDay() !== 5) friday.setUTCDate(friday.getUTCDate() + 1);
    for (const hours of [0, 2]) await create({ ...seed.input, operationId: operation(), startsAt: new Date(friday.getTime() + hours * 3_600_000).toISOString(), studentIds: [fixture.alice.id] });
    const monday = new Date(friday); monday.setUTCDate(monday.getUTCDate() + 2); monday.setUTCHours(16, 0, 0, 0);
    const row = await create({ ...seed.input, operationId: operation(), startsAt: monday.toISOString(), studentIds: [fixture.alice.id] });
    expect(row.warnings).toHaveLength(1);
    await expect(replace(row.targetId, { ...seed.input, operationId: operation(), expectedVersion: 1,
      startsAt: new Date(monday.getTime() - 1).toISOString(), studentIds: [fixture.alice.id] })).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
  });

  it("keeps exactly ten seats when two competing complete rosters request the last place", async () => {
    const seed = await paidSchedulingFixture(fixture, 11);
    const first = await create({ ...seed.input, operationId: operation(), studentIds: seed.studentIds.slice(0, 9) });
    const results = await Promise.allSettled(seed.studentIds.slice(9).map(id => replace(first.targetId, { ...seed.input,
      operationId: operation(), expectedVersion: 1, studentIds: [...seed.studentIds.slice(0, 9), id] })));
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(results.find(row => row.status === "rejected")).toMatchObject({ reason: { code: "SCHEDULE_CONFLICT" } });
    expect(await fixture.admin.sessionAssignment.count({ where: { sessionId: first.targetId, state: "ACTIVE" } })).toBe(10);
    const published = await admin(tx => publishTrainingSession(tx, first.targetId, { operationId: operation(), expectedVersion: 2, confirmed: true }));
    fixture.ownSchedulingRecord("schedule_revisions", published.revisionId);
    published.eventIds.forEach(id => fixture.ownSchedulingRecord("schedule_recipient_events", id));
    expect(published.eventIds).toHaveLength(10);
    expect(await fixture.admin.packageEntitlement.count({ where: { usedSessions: { not: 0 } } })).toBe(0);
  });

  it("blocks concurrent Student overlap across distinct coaches and areas", async () => {
    const seed = await paidSchedulingFixture(fixture, 3);
    const coach = await fixture.admin.schedulingCoach.create({ data: { id: seed.owned("scheduling_coaches"), displayName: "Synthetic Other Coach", createdById: fixture.actor.id } });
    const area = await fixture.admin.trainingArea.create({ data: { id: seed.owned("training_areas"), displayName: "Synthetic Other Area", createdById: fixture.actor.id } });
    for (const resource of [{ coachId: coach.id }, { areaId: area.id }]) await fixture.admin.schedulingAvailability.create({ data: {
      ...resource, id: seed.owned("scheduling_availability"), startsAt: seed.session.startsAt, endsAt: seed.session.endsAt, createdById: fixture.actor.id,
    } });
    const results = await Promise.allSettled([create({ ...seed.input, operationId: operation() }),
      create({ ...seed.input, operationId: operation(), coachId: coach.id, areaId: area.id })]);
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(results.find(row => row.status === "rejected")).toMatchObject({ reason: { code: "SCHEDULE_INELIGIBLE" } });
  });

  it("excludes expired unpublished holds from the reservation budget without erasing history", async () => {
    const seed = await paidSchedulingFixture(fixture, 2);
    for (let index = 0; index < 10; index++) {
      const startsAt = new Date(Date.now() - (index + 2) * 86_400_000);
      const s = await fixture.admin.groupTrainingSession.create({ data: { id: seed.owned("group_training_sessions"), ageBandId: seed.band.id, ageBandVersion: 1,
        coachId: seed.coach.id, areaId: seed.area.id, studentType: "NEW_WHITE_BELT", startsAt, endsAt: new Date(startsAt.getTime() + 90 * 60_000),
        displaySnapshot: { coachName: seed.coach.displayName, areaName: seed.area.displayName }, createdById: fixture.actor.id, updatedById: fixture.actor.id,
      } });
      await fixture.admin.sessionAssignment.create({ data: { id: seed.owned("session_assignments"), sessionId: s.id, studentId: fixture.alice.id,
        entitlementId: seed.aliceGrant.id, eligibilitySnapshot: {}, createdById: fixture.actor.id,
      } });
    }
    const row = await create({ ...seed.input, operationId: operation(), studentIds: [fixture.alice.id] });
    expect(row.assignmentIds).toHaveLength(1);
    expect(await fixture.admin.groupTrainingSession.count({ where: { state: "DRAFT" } })).toBe(11);
  });

  it("preserves account, checkout, payment, enrollment and package records through all scheduling actions", async () => {
    const seed = await paidSchedulingFixture(fixture, 3);
    const snapshot = async () => ({ users: await fixture.admin.user.findMany({ orderBy: { id: "asc" } }),
      checkouts: await fixture.admin.enrollmentCheckout.findMany({ orderBy: { id: "asc" } }),
      payments: await fixture.admin.enrollmentPayment.findMany({ orderBy: { id: "asc" } }),
      enrollments: await fixture.admin.studentEnrollment.findMany({ orderBy: { id: "asc" } }),
      grants: await fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } }) });
    const before = await snapshot(); const first = await create({ ...seed.input, operationId: operation() });
    const second = await replace(first.targetId, { ...seed.input, operationId: operation(), expectedVersion: 1 });
    const published = await admin(tx => publishTrainingSession(tx, second.targetId, { operationId: operation(), expectedVersion: 2, confirmed: true }));
    fixture.ownSchedulingRecord("schedule_revisions", published.revisionId);
    published.eventIds.forEach(id => fixture.ownSchedulingRecord("schedule_recipient_events", id));
    expect(await snapshot()).toEqual(before);
  });
});
