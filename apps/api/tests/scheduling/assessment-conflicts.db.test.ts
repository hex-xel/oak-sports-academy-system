import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "./helpers.js";

const fixture = createSecurityDatabase({ concurrency: true });
const slots: string[] = [];
const slotId = () => { const id = randomUUID(); slots.push(id); return id; };
const saveSlot = (id: string, start: Date, end: Date) => fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`
  SELECT * FROM public.oak_trial_slot_save(${id}::uuid,${randomUUID()}::uuid,0,${start}::timestamptz,${end}::timestamptz,10,true)`);

describe("shared trial and training booking boundary", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterEach(async () => {
    for (const id of slots) {
      await fixture.admin.$executeRaw`DELETE FROM public.trial_slot_operations WHERE slot_id=${id}::uuid`;
      await fixture.admin.trialSlot.deleteMany({ where: { id } });
    }
    slots.length = 0;
  });
  afterAll(() => fixture.close());

  it("rejects trials overlapping classes but permits adjacent slots and cancelled classes", async () => {
    const seed = await schedulingFixture(fixture);
    await expect(saveSlot(slotId(), seed.session.startsAt, seed.session.endsAt)).rejects.toBeDefined();
    expect(await fixture.admin.trialSlot.count()).toBe(0);
    await saveSlot(slotId(), seed.session.endsAt, new Date(seed.session.endsAt.getTime() + 90 * 60_000));
    await fixture.admin.groupTrainingSession.update({ where: { id: seed.session.id }, data: {
      state: "CANCELLED", version: 2, cancelledAt: new Date(), cancellationReason: "Synthetic conflict test",
    } });
    await saveSlot(slotId(), seed.session.startsAt, seed.session.endsAt);
    expect(await fixture.admin.trialSlot.count()).toBe(2);
  });

  it("rejects class creation and changes against active assessments, allowing closed slots", async () => {
    const seed = await schedulingFixture(fixture);
    const start = new Date(seed.session.endsAt.getTime() + 3_600_000);
    const end = new Date(start.getTime() + 90 * 60_000);
    const id = slotId(); await saveSlot(id, start, end);
    const classId = seed.owned("group_training_sessions");
    await expect(fixture.admin.groupTrainingSession.create({ data: { ...seed.session, displaySnapshot: { coachName: seed.coach.displayName, areaName: seed.area.displayName }, id: classId, startsAt: start, endsAt: end } })).rejects.toBeDefined();
    await expect(fixture.admin.groupTrainingSession.update({ where: { id: seed.session.id }, data: {
      startsAt: start, endsAt: end, version: 2,
    } })).rejects.toBeDefined();
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id: seed.session.id } })).version).toBe(1);
    await fixture.admin.trialSlot.update({ where: { id }, data: { active: false, version: 2 } });
    await fixture.admin.groupTrainingSession.create({ data: { ...seed.session, displaySnapshot: { coachName: seed.coach.displayName, areaName: seed.area.displayName }, id: classId, startsAt: start, endsAt: end } });
  });

  it("has one winner when class creation races an assessment slot", async () => {
    const seed = await schedulingFixture(fixture);
    const start = new Date(seed.session.endsAt.getTime() + 3_600_000);
    const end = new Date(start.getTime() + 90 * 60_000);
    const id = slotId(); const classId = seed.owned("group_training_sessions");
    const results = await Promise.allSettled([
      saveSlot(id, start, end),
      fixture.admin.groupTrainingSession.create({ data: { ...seed.session, displaySnapshot: { coachName: seed.coach.displayName, areaName: seed.area.displayName }, id: classId, startsAt: start, endsAt: end } }),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(await fixture.admin.trialSlot.count({ where: { id } }) + await fixture.admin.groupTrainingSession.count({ where: { id: classId } })).toBe(1);
  });

  it("previews assessment conflicts for Admin without exposing other Students, and denies Students", async () => {
    const seed = await schedulingFixture(fixture);
    const query = () => fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`
      SELECT * FROM public.oak_assessment_interval_conflicts(${seed.session.startsAt}::timestamptz,${seed.session.endsAt}::timestamptz)`);
    expect(await query()).toEqual([{ assessment: false, training: true }]);
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`
      SELECT * FROM public.oak_assessment_interval_conflicts(${seed.session.startsAt}::timestamptz,${seed.session.endsAt}::timestamptz)`)).rejects.toBeDefined();
  });

  it("also protects legacy confirmed assessments that have no registration slot", async () => {
    const seed = await schedulingFixture(fixture);
    const application = await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { currentUserId: fixture.alice.id } });
    await expect(fixture.admin.trialAssessment.create({ data: {
      applicationId: application.id, operationId: randomUUID(), startsAt: seed.session.startsAt,
      endsAt: seed.session.endsAt, capacity: 10, scheduledBy: fixture.actor.id,
    } })).rejects.toBeDefined();
    const start = new Date(seed.session.endsAt.getTime() + 3_600_000);
    const end = new Date(start.getTime() + 90 * 60_000);
    await fixture.admin.trialAssessment.create({ data: {
      applicationId: application.id, operationId: randomUUID(), startsAt: start,
      endsAt: end, capacity: 10, scheduledBy: fixture.actor.id,
    } });
    await fixture.admin.registrationApplication.update({ where: { id: application.id }, data: { status: "FREE_TRIAL_SCHEDULED", approvedAt: null } });
    const id = seed.owned("group_training_sessions");
    await expect(fixture.admin.groupTrainingSession.create({ data: {
      ...seed.session, id, startsAt: start, endsAt: end,
      displaySnapshot: { coachName: seed.coach.displayName, areaName: seed.area.displayName },
    } })).rejects.toBeDefined();
    expect(await fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`
      SELECT * FROM public.oak_assessment_interval_conflicts(${start}::timestamptz,${end}::timestamptz)`))
      .toEqual([{ assessment: true, training: false }]);
  });
});
