import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { SchedulingDraftReceipt } from "@oak/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "./helpers.js";
import { createTrainingDraft, replaceTrainingDraft, listSchedulingCandidates, listSchedulingBands, initializeSchedulingBands } from "../../src/modules/scheduling/scheduling.service.js";
import { updateSchedulingResource } from "../../src/modules/scheduling/configuration.service.js";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";

const fixture = createSecurityDatabase({ concurrency: true });
const admin = <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => fixture.asUser(fixture.actor.id, work);
function operation() { const id = randomUUID(); fixture.ownSchedulingRecord("scheduling_operations", id); return id; }
function own(receipt: SchedulingDraftReceipt) {
  fixture.ownSchedulingRecord("group_training_sessions", receipt.targetId);
  fixture.ownSchedulingRecord("schedule_revisions", receipt.revisionId);
  receipt.assignmentIds.forEach(id => fixture.ownSchedulingRecord("session_assignments", id));
  return receipt;
}
async function seedDraft() {
  const seed = await schedulingFixture(fixture);
  await fixture.admin.groupTrainingSession.update({ where: { id: seed.session.id }, data: {
    state: "CANCELLED", version: 2, cancelledAt: new Date(), cancellationReason: "Synthetic baseline cancellation",
  } });
  for (const user of [fixture.alice, fixture.bob]) {
    const enrolled = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { userId: user.id } });
    const birth = new Date(seed.session.startsAt); birth.setUTCFullYear(birth.getUTCFullYear() - 8);
    await fixture.admin.studentProfile.create({ data: { applicationId: enrolled.applicationId,
      firstName: user.displayName, surname: "Fixture", gender: "female", dateOfBirth: birth, ageAtSubmission: 8,
      mobile: "9171234567", houseAndLot: "Synthetic", barangay: "Synthetic", municipality: "Taguig", province: "Metro Manila",
      validIdType: "school-id", guardianName: "Synthetic Guardian", guardianRelationship: "parent", guardianOccupation: "Synthetic", guardianContact: "9171234567",
    } });
  }
  for (const resource of [{ coachId: seed.coach.id }, { areaId: seed.area.id }]) {
    await fixture.admin.schedulingAvailability.create({ data: { ...resource, id: seed.owned("scheduling_availability"),
      startsAt: new Date(seed.session.startsAt.getTime() - 86_400_000), endsAt: new Date(seed.session.startsAt.getTime() + 14 * 86_400_000), createdById: fixture.actor.id,
    } });
  }
  const input = { operationId: operation(), startsAt: seed.session.startsAt.toISOString(), ageBandId: seed.band.id,
    coachId: seed.coach.id, areaId: seed.area.id, studentType: "newly-white-belt" as const, capacity: 10, studentIds: [fixture.alice.id, fixture.bob.id] };
  return { ...seed, input };
}
async function create(input: unknown) { return own(await admin(tx => createTrainingDraft(tx, input))); }
async function replace(id: string, input: unknown) { return own(await admin(tx => replaceTrainingDraft(tx, id, input))); }

describe("future Draft final-roster reservation boundary", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterAll(() => fixture.close());

  it("returns a specific conflict and rolls back a Draft overlapping an assessment slot", async () => {
    const seed = await seedDraft();
    const id = randomUUID();
    await fixture.admin.trialSlot.create({ data: { id, startsAt: seed.session.startsAt, endsAt: seed.session.endsAt, capacity: 10 } });
    try {
      await expect(create(seed.input)).rejects.toMatchObject({ code: "SCHEDULE_ASSESSMENT_CONFLICT" });
      expect(await fixture.admin.groupTrainingSession.count({ where: { state: "DRAFT" } })).toBe(0);
    } finally { await fixture.admin.trialSlot.delete({ where: { id } }); }
  });

  it("saves custom duration, rejects partial minutes and preserves the legacy default replay", async () => {
    const seed = await seedDraft();
    const defaultDraft = await create(seed.input);
    const defaultEnd = new Date(Date.parse(seed.input.startsAt) + 90 * 60_000).toISOString();
    expect(await create({ ...seed.input, endsAt: defaultEnd })).toEqual(defaultDraft);
    expect(await create({ ...seed.input, classType: "GROUP" })).toEqual(defaultDraft);
    const customEnd = new Date(Date.parse(seed.input.startsAt) + 120 * 60_000).toISOString();
    const changed = await replace(defaultDraft.targetId, { ...seed.input, operationId: operation(), expectedVersion: 1, endsAt: customEnd });
    expect(await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id: changed.targetId } })).toMatchObject({ endsAt: new Date(customEnd), version: 2 });
    await expect(replace(changed.targetId, { ...seed.input, operationId: operation(), expectedVersion: 2,
      endsAt: new Date(Date.parse(customEnd) + 1).toISOString() })).rejects.toThrow();
    expect(await fixture.admin.packageEntitlement.findUnique({ where: { id: seed.aliceGrant.id } })).toEqual(seed.aliceGrant);
  });

  it("initializes only the four fixed policies explicitly with an audited replayable operation", async () => {
    expect(await admin(tx => listSchedulingBands(tx))).toEqual([]);
    const id = operation(); const receipt = await admin(tx => initializeSchedulingBands(tx, id));
    receipt.bands.forEach(row => fixture.ownSchedulingRecord("scheduling_age_bands", row.id));
    expect(receipt.bands.map(row => [row.minAge, row.maxAge])).toEqual([[3, 5], [6, 10], [11, 15], [16, null]]);
    expect(await admin(tx => initializeSchedulingBands(tx, id))).toEqual(receipt);
    expect(await fixture.admin.auditLog.count()).toBe(1);
    expect(await fixture.admin.schedulingCoach.count()).toBe(0);
    expect(await fixture.admin.schedulingAvailability.count()).toBe(0);
    await expect(fixture.asUser(fixture.alice.id, tx => initializeSchedulingBands(tx, operation()))).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("reserves an undersized Draft with shortfall warnings, private snapshots and no attendance/event side effects", async () => {
    const seed = await seedDraft(); const first = await create(seed.input);
    expect(first.status).toBe("Draft"); expect(first.assignmentIds).toHaveLength(2);
    expect(first.warnings).toHaveLength(2);
    expect(await fixture.admin.packageEntitlement.findUnique({ where: { id: seed.aliceGrant.id } })).toEqual(seed.aliceGrant);
    expect(await fixture.admin.scheduleRecipientEvent.count()).toBe(1);
    await fixture.asUser(fixture.alice.id, async tx => {
      expect(await tx.groupTrainingSession.findUnique({ where: { id: first.targetId } })).toBeNull();
      expect(await tx.sessionAssignment.count({ where: { sessionId: first.targetId } })).toBe(0);
    });
    const row = await fixture.admin.sessionAssignment.findUniqueOrThrow({ where: { id: first.assignmentIds[0]! } });
    expect(row.eligibilitySnapshot).toMatchObject({ age: 8, bandVersion: 1, frequency: 2 });
    expect(JSON.stringify(first)).not.toContain("checkoutId");
    expect(verifyAuditChain(await fixture.admin.auditLog.findMany()).valid).toBe(true);
    expect((await admin(tx => listSchedulingBands(tx))).map(row => row.code)).toEqual(["AGE_6_10"]);
  });

  it("replaces the final roster without counting itself and reactivates the same released seat", async () => {
    const seed = await seedDraft(); const first = await create(seed.input);
    const empty = await replace(first.targetId, { ...seed.input, operationId: operation(), expectedVersion: 1, studentIds: [] });
    expect(empty.assignmentIds).toEqual([]);
    expect(await fixture.admin.sessionAssignment.count({ where: { sessionId: first.targetId, state: "RELEASED" } })).toBe(2);
    const again = await replace(first.targetId, { ...seed.input, operationId: operation(), expectedVersion: 2 });
    expect(again.assignmentIds).toEqual(first.assignmentIds); expect(again.version).toBe(3);
    expect(await create(seed.input)).toEqual(first);
    await expect(create({ ...seed.input, capacity: 9 })).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    await expect(replace(first.targetId, { ...seed.input, operationId: operation(), expectedVersion: 1 })).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    expect(await fixture.admin.auditLog.count({ where: { action: "SCHEDULE_DRAFT_SAVED" } })).toBe(3);
  });

  it("rolls complete draft/roster/receipt/revision/audit back together", async () => {
    const seed = await seedDraft();
    await expect(admin(async tx => { own(await createTrainingDraft(tx, seed.input)); throw new Error("Synthetic rollback"); })).rejects.toThrow("Synthetic rollback");
    expect(await fixture.admin.groupTrainingSession.count()).toBe(1);
    expect(await fixture.admin.scheduleRevision.count()).toBe(1);
    expect(await fixture.admin.auditLog.count()).toBe(0);
    const first = await create(seed.input);
    expect(first.version).toBe(1);
  });

  it("rejects the whole roster when one Student becomes age-ineligible and returns a minimal reason", async () => {
    const seed = await seedDraft(); const first = await create(seed.input);
    const enrolled = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { userId: fixture.bob.id } });
    const birth = new Date(seed.session.startsAt); birth.setUTCFullYear(birth.getUTCFullYear() - 2);
    await fixture.admin.studentProfile.update({ where: { applicationId: enrolled.applicationId }, data: { dateOfBirth: birth } });
    await expect(replace(first.targetId, { ...seed.input, operationId: operation(), expectedVersion: 1 })).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id: first.targetId } })).version).toBe(1);
    const page = await admin(tx => listSchedulingCandidates(tx, { sessionId: first.targetId }));
    expect(page.items.find(row => row.studentId === fixture.bob.id)).toEqual({ studentId: fixture.bob.id, studentName: fixture.bob.displayName, eligible: false, reason: "AGE_BAND" });
    expect(Object.keys(page.items[0]!).sort()).toEqual(["eligible", "reason", "studentId", "studentName"]);
  });

  it("enforces weekly q and half-open back-to-back intervals without deducting balance", async () => {
    const seed = await seedDraft(); const first = await create(seed.input);
    const later = new Date(seed.session.endsAt);
    const second = await create({ ...seed.input, operationId: operation(), startsAt: later.toISOString() });
    expect(second.warnings).toEqual([]);
    await expect(create({ ...seed.input, operationId: operation(), startsAt: new Date(later.getTime() + 90 * 60_000).toISOString() }))
      .rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    const same = await replace(first.targetId, { ...seed.input, operationId: operation(), expectedVersion: 1 });
    expect(same.warnings).toEqual([]);
    expect((await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.aliceGrant.id } })).usedSessions).toBe(0);
  });

  it("blocks resource overlap even with an empty roster, outside windows and stale eligibility", async () => {
    const seed = await seedDraft(); const first = await create(seed.input);
    await expect(create({ ...seed.input, operationId: operation(), studentIds: [] })).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    await expect(create({ ...seed.input, operationId: operation(), startsAt: new Date(seed.session.startsAt.getTime() + 15 * 86_400_000).toISOString(), studentIds: [] }))
      .rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    await fixture.admin.user.update({ where: { id: fixture.alice.id }, data: { status: "SUSPENDED" } });
    await expect(replace(first.targetId, { ...seed.input, operationId: operation(), expectedVersion: 1 })).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
  });

  it("checks full paid interval, frozen training type, weekday preference and roster capacity", async () => {
    const seed = await seedDraft();
    const windows = await fixture.admin.schedulingAvailability.findMany();
    for (const window of windows) await fixture.admin.schedulingAvailability.update({ where: { id: window.id }, data: {
      endsAt: new Date(seed.aliceGrant.endsAt.getTime() + 86_400_000), version: 2,
    } });
    await expect(create({ ...seed.input, startsAt: new Date(seed.aliceGrant.endsAt.getTime() - 90 * 60_000 + 1).toISOString() }))
      .rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    await expect(create({ ...seed.input, startsAt: new Date(seed.aliceGrant.endsAt.getTime() - 120 * 60_000).toISOString(),
      endsAt: new Date(seed.aliceGrant.endsAt.getTime() + 60_000).toISOString() })).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    await expect(create({ ...seed.input, studentType: "experienced", program: "mixed" })).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    const saturday = new Date(seed.session.startsAt);
    while (saturday.getUTCDay() !== 6) saturday.setUTCDate(saturday.getUTCDate() + 1);
    await expect(create({ ...seed.input, startsAt: saturday.toISOString() })).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    await expect(create({ ...seed.input, capacity: 3, studentIds: [fixture.alice.id, fixture.bob.id, randomUUID(), randomUUID()] }))
      .rejects.toMatchObject({ code: "SCHEDULE_CAPACITY_FULL" });
    expect(await fixture.admin.auditLog.count()).toBe(0);
  });

  it("retains past Published reservations in the ten-session package budget", async () => {
    const seed = await seedDraft();
    for (let index = 0; index < 10; index++) {
      const startsAt = new Date(Date.now() - (index + 2) * 86_400_000);
      const s = await fixture.admin.groupTrainingSession.create({ data: { id: seed.owned("group_training_sessions"),
        ageBandId: seed.band.id, ageBandVersion: 1, coachId: seed.coach.id, areaId: seed.area.id, studentType: "NEW_WHITE_BELT",
        startsAt, endsAt: new Date(startsAt.getTime() + 90 * 60_000), state: "PUBLISHED", publishedAt: new Date(),
        displaySnapshot: { coachName: seed.coach.displayName, areaName: seed.area.displayName }, createdById: fixture.actor.id, updatedById: fixture.actor.id,
      } });
      await fixture.admin.sessionAssignment.create({ data: { id: seed.owned("session_assignments"), sessionId: s.id,
        studentId: fixture.alice.id, entitlementId: seed.aliceGrant.id, eligibilitySnapshot: {}, publishedAt: new Date(), createdById: fixture.actor.id,
      } });
    }
    const empty = await create({ ...seed.input, studentIds: [] });
    const preview = await admin(tx => listSchedulingCandidates(tx, { sessionId: empty.targetId }));
    expect(preview.items.find(row => row.studentId === fixture.alice.id)?.reason).toBe("RESERVATION_BUDGET");
    await expect(replace(empty.targetId, { ...seed.input, operationId: operation(), expectedVersion: 1 })).rejects.toMatchObject({ code: "SCHEDULE_INELIGIBLE" });
    expect((await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.aliceGrant.id } })).usedSessions).toBe(0);
  });

  it("serializes identical saves and competing same-version replacements", async () => {
    const seed = await seedDraft(); const pair = await Promise.all([create(seed.input), create(seed.input)]);
    expect(pair[0]).toEqual(pair[1]);
    const results = await Promise.allSettled([[], [fixture.alice.id]].map(studentIds => replace(pair[0]!.targetId,
      { ...seed.input, operationId: operation(), expectedVersion: 1, studentIds })));
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(results.find(row => row.status === "rejected")).toMatchObject({ reason: { code: "SCHEDULE_CONFLICT" } });
    expect(await fixture.admin.auditLog.count()).toBe(2);
  });

  it("serializes cross-session overlap and configuration deactivation against a new hold", async () => {
    const seed = await seedDraft();
    const results = await Promise.allSettled([create(seed.input), create({ ...seed.input, operationId: operation() })]);
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    await expect(admin(tx => updateSchedulingResource(tx, "coach", seed.coach.id, {
      operationId: operation(), expectedVersion: 1, displayName: seed.coach.displayName, active: false,
    }))).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    expect(await fixture.admin.groupTrainingSession.count({ where: { state: "DRAFT" } })).toBe(1);
  });

  it("denies Student/unscoped mutation/preview and rejects forged SQL bodies", async () => {
    const seed = await seedDraft();
    await expect(fixture.asUser(fixture.alice.id, tx => createTrainingDraft(tx, seed.input))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.oak_schedule_draft(${operation()}::uuid,NULL,NULL,'{}'::jsonb)`).rejects.toThrow();
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`SELECT public.oak_schedule_eligible(${seed.session.id}::uuid,NULL,20,NULL)`)).rejects.toThrow();
    for (const patch of [{ state: "PUBLISHED" }, { studentIds: [fixture.alice.id, fixture.alice.id.toUpperCase()] }, { startsAt: "2026-02-30T01:00:00.000Z" }, { usedSessions: 1 }]) {
      const { operationId: _operation, ...payload } = { ...seed.input, ...patch };
      const rows = await admin(tx => tx.$queryRaw<Array<{ outcome: string }>>`SELECT * FROM public.oak_schedule_draft(${operation()}::uuid,NULL,NULL,${JSON.stringify(payload)}::jsonb)`);
      expect(rows[0]?.outcome).toBe("INVALID");
    }
    expect(await fixture.admin.auditLog.count()).toBe(0);
    await expect(replace(seed.session.id, { ...seed.input, operationId: operation(), expectedVersion: 2 })).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
  });

  it("paginates candidate previews and treats filters literally without writes", async () => {
    const seed = await seedDraft(); const draft = await create({ ...seed.input, studentIds: [] });
    const first = await admin(tx => listSchedulingCandidates(tx, { sessionId: draft.targetId, limit: 1 }));
    expect(first.items).toHaveLength(1); expect(first.nextCursor).not.toBeNull();
    const second = await admin(tx => listSchedulingCandidates(tx, { sessionId: draft.targetId, limit: 1, cursor: first.nextCursor }));
    expect(second.items).toHaveLength(1); expect(second.nextCursor).toBeNull();
    expect(second.items[0]?.studentId).not.toBe(first.items[0]?.studentId);
    expect((await admin(tx => listSchedulingCandidates(tx, { sessionId: draft.targetId, search: "%" }))).items).toEqual([]);
    expect(await fixture.admin.auditLog.count()).toBe(1);
  });
});
