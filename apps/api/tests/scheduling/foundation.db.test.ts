import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { checkSchedulingFoundationSecurity, SCHEDULING_TABLES } from "../../scripts/helpers/scheduling-security.js";
import { schedulingFixture } from "./helpers.js";

const fixture = createSecurityDatabase();

describe("scheduling structural foundation and restricted joined reads", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterAll(() => fixture.close());

  it("keeps tables behind RLS with only reviewed own-read/configuration entry points", async () => {
    await checkSchedulingFoundationSecurity(fixture.runtime, "oak_api_test");
    const permissions = await fixture.runtime.$queryRaw<Array<{ writes: bigint }>>`SELECT count(*) AS writes FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
      AND p.proname LIKE 'oak_schedule_%' AND p.proname NOT IN('oak_schedule_session_visible','oak_schedule_configure','oak_schedule_draft','oak_schedule_eligible','oak_schedule_initialize_bands','oak_schedule_publish','oak_schedule_revise','oak_schedule_cancel','oak_schedule_recommendation_inputs','oak_schedule_available')
      AND has_function_privilege(current_user,p.oid,'EXECUTE')`;
    expect(permissions).toEqual([{ writes: 0n }]);
    expect(SCHEDULING_TABLES).toHaveLength(9);
  });

  it("returns only own published assignments and events, never classmates or Admin evidence/directories", async () => {
    const seed = await schedulingFixture(fixture);
    await fixture.asUser(fixture.alice.id, async tx => {
      const rows = await tx.sessionAssignment.findMany({ include: { session: true } });
      expect(rows.map(row => row.id)).toEqual([seed.alice.id]);
      expect(rows[0]?.session.id).toBe(seed.session.id);
      const shared = await tx.groupTrainingSession.findUnique({ where: { id: seed.session.id }, include: { assignments: true } });
      expect(shared?.assignments.map(row => row.id)).toEqual([seed.alice.id]);
      expect(await tx.sessionAssignment.findUnique({ where: { id: seed.bob.id } })).toBeNull();
      expect((await tx.scheduleRecipientEvent.findMany()).map(row => row.id)).toEqual([seed.event.id]);
      expect(await tx.scheduleRevision.count()).toBe(0);
      expect(await tx.schedulingOperation.count()).toBe(0);
      expect(await tx.schedulingCoach.count()).toBe(0);
      expect(await tx.trainingArea.count()).toBe(0);
      expect(await tx.schedulingAvailability.count()).toBe(0);
      expect(await tx.schedulingAgeBand.count()).toBe(0);
    });
    await fixture.asUser(fixture.bob.id, async tx => {
      expect((await tx.sessionAssignment.findMany()).map(row => row.id)).toEqual([seed.bob.id]);
      expect(await tx.scheduleRecipientEvent.count()).toBe(0);
    });
    await fixture.asUser(fixture.actor.id, async tx => {
      expect(await tx.sessionAssignment.count()).toBe(2);
      expect(await tx.scheduleRevision.count()).toBe(1);
    });
    expect(await fixture.runtime.groupTrainingSession.count()).toBe(0);
    expect(await fixture.runtime.sessionAssignment.count()).toBe(0);
    expect(await fixture.runtime.scheduleRecipientEvent.count()).toBe(0);
  });

  it("hides an own unpublished seat and a foreign-only session even when another own class is visible", async () => {
    const seed = await schedulingFixture(fixture);
    const { id: _id, createdAt: _created, updatedAt: _updated, displaySnapshot: _display, ...base } = seed.session;
    const draft = await fixture.admin.groupTrainingSession.create({ data: { ...base, id: seed.owned("group_training_sessions"),
      state: "DRAFT", publishedAt: null, displaySnapshot: { coachName: "Synthetic Coach", areaName: "Synthetic Area" } } });
    await expect(fixture.admin.sessionAssignment.create({ data: { id: seed.owned("session_assignments"), studentId: fixture.alice.id,
      entitlementId: seed.bobGrant.id, sessionId: draft.id, eligibilitySnapshot: {}, createdById: fixture.actor.id } })).rejects.toThrow();
    await fixture.admin.sessionAssignment.create({ data: { id: seed.owned("session_assignments"), studentId: fixture.alice.id,
      entitlementId: seed.aliceGrant.id, sessionId: draft.id, eligibilitySnapshot: {}, createdById: fixture.actor.id } });
    const foreign = await fixture.admin.groupTrainingSession.create({ data: { ...base, id: seed.owned("group_training_sessions"),
      displaySnapshot: { coachName: "Synthetic Coach", areaName: "Synthetic Area" } } });
    await fixture.admin.sessionAssignment.create({ data: { id: seed.owned("session_assignments"), studentId: fixture.bob.id,
      entitlementId: seed.bobGrant.id, sessionId: foreign.id, eligibilitySnapshot: {}, publishedAt: new Date(), createdById: fixture.actor.id } });
    await fixture.asUser(fixture.alice.id, async tx => {
      expect((await tx.groupTrainingSession.findMany()).map(row => row.id)).toEqual([seed.session.id]);
      expect(await tx.groupTrainingSession.findUnique({ where: { id: draft.id } })).toBeNull();
      expect(await tx.groupTrainingSession.findUnique({ where: { id: foreign.id } })).toBeNull();
    });
    await expect(fixture.asUser(fixture.actor.id, tx => tx.groupTrainingSession.update({ where: { id: seed.session.id }, data: { version: 2 } }))).rejects.toThrow();
  });

  it("enforces fixed age bounds, resource XOR, Group duration/capacity and immutable paid ownership", async () => {
    const seed = await schedulingFixture(fixture);
    await expect(fixture.admin.schedulingAgeBand.create({ data: { id: seed.owned("scheduling_age_bands"), code: "AGE_16_PLUS", minAge: 16, maxAge: 18 } })).rejects.toThrow();
    await expect(fixture.admin.schedulingAgeBand.create({ data: { id: seed.owned("scheduling_age_bands"), code: "AGE_3_5", minAge: 3 } })).rejects.toThrow();
    await expect(fixture.admin.schedulingAvailability.create({ data: { id: seed.owned("scheduling_availability"), coachId: seed.coach.id, areaId: seed.area.id,
      startsAt: seed.session.startsAt, endsAt: seed.session.endsAt, createdById: fixture.actor.id } })).rejects.toThrow();
    await expect(fixture.admin.groupTrainingSession.update({ where: { id: seed.session.id }, data: { capacity: 11, version: 2 } })).rejects.toThrow();
    await expect(fixture.admin.groupTrainingSession.update({ where: { id: seed.session.id }, data: { endsAt: new Date(seed.session.startsAt.getTime() + 60_001), version: 2 } })).rejects.toThrow();
    await expect(fixture.admin.sessionAssignment.update({ where: { id: seed.alice.id }, data: { entitlementId: seed.bobGrant.id, version: 2 } })).rejects.toThrow();
    expect(await fixture.admin.packageEntitlement.findUnique({ where: { id: seed.aliceGrant.id } })).toMatchObject({ totalSessions: 10, usedSessions: 0 });
  });

  it("couples recipient, assignment and revision to the same session and preserves immutable evidence", async () => {
    const seed = await schedulingFixture(fixture);
    await expect(fixture.admin.scheduleRecipientEvent.create({ data: { id: seed.owned("schedule_recipient_events"), recipientId: fixture.bob.id,
      assignmentId: seed.alice.id, sessionId: seed.session.id, revisionId: seed.revision.id, kind: "CHANGED", afterSnapshot: {} } })).rejects.toThrow();
    await expect(fixture.admin.scheduleRecipientEvent.create({ data: { id: seed.owned("schedule_recipient_events"), recipientId: fixture.alice.id,
      assignmentId: seed.alice.id, sessionId: seed.session.id, revisionId: seed.revision.id, kind: "CHANGED",
      afterSnapshot: { roster: [fixture.bob.id] } } })).rejects.toThrow();
    await expect(fixture.admin.schedulingOperation.update({ where: { operationId: seed.operation.operationId }, data: { requestHash: "b".repeat(64) } })).rejects.toThrow();
    await expect(fixture.admin.scheduleRevision.update({ where: { id: seed.revision.id }, data: { afterSnapshot: {} } })).rejects.toThrow();
    await expect(fixture.admin.scheduleRecipientEvent.update({ where: { id: seed.event.id }, data: { kind: "CANCELLED" } })).rejects.toThrow();
    await expect(fixture.admin.schedulingAgeBand.update({ where: { id: seed.band.id }, data: { policyVersion: 2 } })).rejects.toThrow();
  });

  it("retains own cancelled history but prevents terminal resurrection", async () => {
    const seed = await schedulingFixture(fixture);
    await fixture.admin.groupTrainingSession.update({ where: { id: seed.session.id }, data: {
      state: "CANCELLED", version: 2, cancelledAt: new Date(), cancellationReason: "Synthetic cancellation" } });
    await fixture.asUser(fixture.alice.id, async tx => {
      expect(await tx.groupTrainingSession.findUnique({ where: { id: seed.session.id } })).toMatchObject({ state: "CANCELLED" });
      expect(await tx.scheduleRecipientEvent.count()).toBe(1);
    });
    await expect(fixture.admin.groupTrainingSession.update({ where: { id: seed.session.id }, data: {
      state: "PUBLISHED", version: 3, cancelledAt: null, cancellationReason: null } })).rejects.toThrow();
  });

  it("refuses cleanup of an unregistered scheduling row before deleting owned records", async () => {
    const seed = await schedulingFixture(fixture);
    const foreign = randomUUID();
    await fixture.admin.schedulingCoach.create({ data: { id: foreign, displayName: "Synthetic unregistered probe", createdById: fixture.actor.id } });
    try {
      await expect(fixture.reset()).rejects.toThrow("Unowned scheduling data");
      expect(await fixture.admin.groupTrainingSession.count()).toBe(1);
      expect(await fixture.admin.schedulingCoach.findUnique({ where: { id: seed.coach.id } })).not.toBeNull();
    } finally {
      // Only this test-generated probe is removed; no unrecognized/preexisting data is adopted.
      await fixture.admin.schedulingCoach.delete({ where: { id: foreign } });
    }
  });
});
