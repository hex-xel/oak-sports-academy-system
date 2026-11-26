import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SchedulingConfigurationReceipt } from "@oak/shared";
import type { Prisma } from "@prisma/client";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "./helpers.js";
import { createSchedulingResource, updateSchedulingResource, createSchedulingAvailability,
  updateSchedulingAvailability, listSchedulingResources, listSchedulingAvailability } from "../../src/modules/scheduling/configuration.service.js";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";

const fixture = createSecurityDatabase({ concurrency: true });
const asAdmin = <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) => fixture.asUser(fixture.actor.id, callback);
function operation() {
  const id = randomUUID(); fixture.ownSchedulingRecord("scheduling_operations", id); return id;
}
function own(receipt: SchedulingConfigurationReceipt) {
  fixture.ownSchedulingRecord(receipt.kind === "coach" ? "scheduling_coaches" : receipt.kind === "area" ? "training_areas" : "scheduling_availability", receipt.record.id);
  return receipt;
}
async function create(kind: "coach" | "area", displayName = "Synthetic resource") {
  const operationId = operation();
  return own(await asAdmin(tx => createSchedulingResource(tx, kind, { operationId, displayName })));
}

describe("Admin scheduling resource configuration", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterAll(() => fixture.close());

  it("denies Student/unscoped service and SQL writes and keeps resource directories private", async () => {
    const operationId = operation();
    await expect(fixture.asUser(fixture.alice.id, tx => createSchedulingResource(tx, "coach", { operationId, displayName: "Synthetic" })))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.asUser(fixture.alice.id, tx => listSchedulingResources(tx, "coach"))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.asUser(fixture.alice.id, tx => listSchedulingAvailability(tx, { from: "2026-12-01", to: "2026-12-02" })))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.oak_schedule_configure(${operationId}::uuid,'coach',NULL,NULL,'{"displayName":"Synthetic"}'::jsonb)`).rejects.toThrow();
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`SELECT * FROM public.oak_schedule_configure(${operationId}::uuid,'coach',NULL,NULL,'{"displayName":"Synthetic"}'::jsonb)`)).rejects.toThrow();
    await expect(asAdmin(tx => tx.schedulingCoach.create({ data: { displayName: "Synthetic", createdById: fixture.actor.id } }))).rejects.toThrow();
    expect(await fixture.admin.schedulingOperation.count()).toBe(0);
  });

  it("returns the original actor-bound receipt on replay and rejects changed operation reuse", async () => {
    const input = { operationId: operation(), displayName: " Synthetic coach " };
    const first = own(await asAdmin(tx => createSchedulingResource(tx, "coach", input)));
    await asAdmin(tx => updateSchedulingResource(tx, "coach", first.record.id, {
      operationId: operation(), expectedVersion: 1, displayName: "Renamed coach", active: true,
    }));
    expect(await asAdmin(tx => createSchedulingResource(tx, "coach", input))).toEqual(first);
    await expect(asAdmin(tx => createSchedulingResource(tx, "coach", { ...input, displayName: "Changed request" })))
      .rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    await expect(asAdmin(tx => createSchedulingResource(tx, "area", input))).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    // A different verified Admin cannot reuse another actor's operation UUID.
    await fixture.admin.user.update({ where: { id: fixture.bob.id }, data: { role: "ADMIN" } });
    await expect(fixture.asUser(fixture.bob.id, tx => createSchedulingResource(tx, "coach", input))).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    expect(await fixture.admin.schedulingCoach.count()).toBe(1);
    expect(await fixture.admin.schedulingOperation.count()).toBe(2);
    const logs = await fixture.admin.auditLog.findMany();
    expect(logs).toHaveLength(2); expect(verifyAuditChain(logs).valid).toBe(true);
    expect(logs.every(row => row.action === "SCHEDULING_RESOURCE_CHANGED")).toBe(true);
    expect(first.record).toEqual({ id: first.record.id, displayName: "Synthetic coach", active: true, version: 1 });
  });

  it("serializes simultaneous identical creates and same-version competing edits", async () => {
    const input = { operationId: operation(), displayName: "Synthetic concurrent area" };
    const results = await Promise.all([asAdmin(tx => createSchedulingResource(tx, "area", input)), asAdmin(tx => createSchedulingResource(tx, "area", input))]);
    results.forEach(own); expect(results[0]).toEqual(results[1]);
    const id = results[0]!.record.id;
    const edits = ["One", "Two"].map(displayName => ({ operationId: operation(), expectedVersion: 1, displayName, active: true }));
    const settled = await Promise.allSettled(edits.map(input => asAdmin(tx => updateSchedulingResource(tx, "area", id, input))));
    expect(settled.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(settled.find(row => row.status === "rejected")).toMatchObject({ reason: { code: "SCHEDULE_CONFLICT" } });
    expect(await fixture.admin.trainingArea.count()).toBe(1);
    expect(await fixture.admin.schedulingOperation.count()).toBe(2);
    expect(await fixture.admin.auditLog.count()).toBe(2);
    expect(verifyAuditChain(await fixture.admin.auditLog.findMany()).valid).toBe(true);
  });

  it("rolls resource, receipt and audit back together", async () => {
    const operationId = operation();
    await expect(asAdmin(async tx => {
      own(await createSchedulingResource(tx, "coach", { operationId, displayName: "Synthetic rollback" }));
      throw new Error("Synthetic rollback");
    })).rejects.toThrow("Synthetic rollback");
    expect(await fixture.admin.schedulingCoach.count()).toBe(0);
    expect(await fixture.admin.schedulingOperation.count()).toBe(0);
    expect(await fixture.admin.auditLog.count()).toBe(0);
    own(await asAdmin(tx => createSchedulingResource(tx, "coach", { operationId, displayName: "Synthetic rollback" })));
    expect(await fixture.admin.schedulingCoach.count()).toBe(1);
  });

  it("blocks deactivation for held classes and preserves published snapshots and package balances on rename", async () => {
    const seed = await schedulingFixture(fixture);
    for (const kind of ["coach", "area"] as const) {
      const id = kind === "coach" ? seed.coach.id : seed.area.id;
      await expect(asAdmin(tx => updateSchedulingResource(tx, kind, id, { operationId: operation(), expectedVersion: 1,
        displayName: "Synthetic inactive", active: false }))).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
      await asAdmin(tx => updateSchedulingResource(tx, kind, id, { operationId: operation(), expectedVersion: 1,
        displayName: "Synthetic renamed", active: true }));
    }
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id: seed.session.id } })).displaySnapshot).toEqual(seed.session.displaySnapshot);
    expect(await fixture.admin.packageEntitlement.findUnique({ where: { id: seed.aliceGrant.id } })).toEqual(seed.aliceGrant);
    expect(await fixture.admin.sessionAssignment.count()).toBe(2);
    expect(await fixture.admin.scheduleRecipientEvent.count()).toBe(1);
  });

  it.each(["coach", "area"] as const)("protects %s dated coverage, permits another covering window and prevents resource transfer", async kind => {
    const seed = await schedulingFixture(fixture);
    const filter = kind === "coach" ? { coachId: seed.coach.id } : { areaId: seed.area.id };
    const payload = { ...filter, startsAt: seed.session.startsAt.toISOString(), endsAt: seed.session.endsAt.toISOString() };
    const first = own(await asAdmin(tx => createSchedulingAvailability(tx, { operationId: operation(), ...payload })));
    const short = { ...payload, startsAt: new Date(seed.session.startsAt.getTime() + 60_000).toISOString(), expectedVersion: 1 };
    await expect(asAdmin(tx => updateSchedulingAvailability(tx, first.record.id, { operationId: operation(), ...short })))
      .rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    await expect(asAdmin(tx => createSchedulingAvailability(tx, { operationId: operation(), ...payload }))).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    const second = own(await asAdmin(tx => createSchedulingAvailability(tx, { operationId: operation(), ...payload,
      startsAt: new Date(seed.session.startsAt.getTime() - 60_000).toISOString() })));
    const edited = await asAdmin(tx => updateSchedulingAvailability(tx, first.record.id, { operationId: operation(), ...short }));
    expect(edited.record.version).toBe(2);
    await expect(asAdmin(tx => updateSchedulingAvailability(tx, first.record.id, { operationId: operation(), expectedVersion: 2,
      ...(kind === "coach" ? { areaId: seed.area.id } : { coachId: seed.coach.id }), startsAt: payload.startsAt, endsAt: payload.endsAt }))).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    const day = payload.startsAt.slice(0, 10);
    const page = await asAdmin(tx => listSchedulingAvailability(tx, { from: day, to: day, ...filter, limit: 1 }));
    expect(page.items).toHaveLength(1); expect(page.nextCursor).not.toBeNull();
    const next = await asAdmin(tx => listSchedulingAvailability(tx, { from: day, to: day, ...filter, cursor: page.nextCursor, limit: 1 }));
    expect(new Set([...page.items, ...next.items].map(row => row.id))).toEqual(new Set([first.record.id, second.record.id]));
    expect(next.nextCursor).toBeNull();
  });

  it("protects ongoing published and future Draft holds while ignoring cancelled/expired Draft history", async () => {
    const seed = await schedulingFixture(fixture);
    const begins = new Date(Date.now() - 30 * 60_000);
    await fixture.admin.groupTrainingSession.update({ where: { id: seed.session.id }, data: {
      startsAt: begins, endsAt: new Date(begins.getTime() + 90 * 60_000), version: 2,
    } });
    const deactivate = () => asAdmin(tx => updateSchedulingResource(tx, "coach", seed.coach.id, {
      operationId: operation(), expectedVersion: 1, displayName: seed.coach.displayName, active: false,
    }));
    await expect(deactivate()).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    await fixture.admin.groupTrainingSession.update({ where: { id: seed.session.id }, data: {
      state: "CANCELLED", version: 3, cancelledAt: new Date(), cancellationReason: "Synthetic fixture cancellation",
    } });
    const draft = await fixture.admin.groupTrainingSession.create({ data: {
      id: seed.owned("group_training_sessions"), ageBandId: seed.band.id, ageBandVersion: 1, coachId: seed.coach.id,
      areaId: seed.area.id, studentType: "NEW_WHITE_BELT", startsAt: seed.session.startsAt, endsAt: seed.session.endsAt,
      displaySnapshot: { coachName: seed.coach.displayName, areaName: seed.area.displayName },
      createdById: fixture.actor.id, updatedById: fixture.actor.id,
    } });
    await expect(deactivate()).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    const past = new Date(Date.now() - 2 * 86_400_000);
    await fixture.admin.groupTrainingSession.update({ where: { id: draft.id }, data: {
      startsAt: past, endsAt: new Date(past.getTime() + 90 * 60_000), version: 2,
    } });
    expect((await deactivate()).record).toMatchObject({ active: false, version: 2 });
  });

  it("allows unused deactivation and rejects windows for inactive or missing resources", async () => {
    const first = await create("coach");
    const deactivated = await asAdmin(tx => updateSchedulingResource(tx, "coach", first.record.id, {
      operationId: operation(), expectedVersion: 1, displayName: "Synthetic inactive", active: false,
    }));
    expect(deactivated.record).toMatchObject({ active: false, version: 2 });
    for (const coachId of [first.record.id, randomUUID()]) {
      await expect(asAdmin(tx => createSchedulingAvailability(tx, { operationId: operation(), coachId,
        startsAt: "2026-12-01T01:00:00.000Z", endsAt: "2026-12-01T04:00:00.000Z" }))).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(await fixture.admin.schedulingAvailability.count()).toBe(0);
  });

  it("bounds and filters directories without leaking actor metadata or inventing resources", async () => {
    expect(await asAdmin(tx => listSchedulingResources(tx, "coach"))).toEqual({ items: [], nextCursor: null });
    await create("coach", "Synthetic Alpha"); await create("coach", "Synthetic Beta"); await create("area", "Synthetic Alpha");
    const page = await asAdmin(tx => listSchedulingResources(tx, "coach", { limit: 1, active: "true" }));
    expect(page.items).toHaveLength(1); expect(page.nextCursor).not.toBeNull();
    const next = await asAdmin(tx => listSchedulingResources(tx, "coach", { limit: 1, cursor: page.nextCursor }));
    expect(next.items).toHaveLength(1); expect(next.items[0]?.id).not.toBe(page.items[0]?.id); expect(next.nextCursor).toBeNull();
    expect(Object.keys(page.items[0]!).sort()).toEqual(["active", "displayName", "id", "version"]);
    expect((await asAdmin(tx => listSchedulingResources(tx, "coach", { search: "alpha" }))).items).toHaveLength(1);
    await expect(asAdmin(tx => listSchedulingResources(tx, "coach", { cursor: randomUUID() }))).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
    expect(await fixture.admin.groupTrainingSession.count()).toBe(0);
    expect(await fixture.admin.packageEntitlement.count()).toBe(0);
  });

  it("rejects forged profile/window payloads at service and SQL boundaries", async () => {
    await expect(asAdmin(tx => createSchedulingResource(tx, "coach", { operationId: operation(), displayName: "Synthetic", role: "ADMIN" }))).rejects.toThrow();
    for (const payload of [{ displayName: "Synthetic", active: false }, { displayName: "Synthetic", createdById: fixture.bob.id },
      { displayName: " " }, { displayName: "Synthetic", password: "synthetic-never-stored" }]) {
      const id = operation();
      const rows = await asAdmin(tx => tx.$queryRaw<Array<{ outcome: string }>>`SELECT * FROM public.oak_schedule_configure(${id}::uuid,'coach',NULL,NULL,${JSON.stringify(payload)}::jsonb)`);
      expect(rows[0]?.outcome).toBe("INVALID");
    }
    const resource = await create("coach");
    for (const patch of [{ endsAt: "2026-12-01T01:00:00.000Z" }, { areaId: randomUUID() }, { startsAt: "2026-02-30T01:00:00.000Z" }, { ownerId: fixture.actor.id }]) {
      const id = operation(); const payload = { coachId: resource.record.id, startsAt: "2026-12-01T01:00:00.000Z", endsAt: "2026-12-01T04:00:00.000Z", ...patch };
      const rows = await asAdmin(tx => tx.$queryRaw<Array<{ outcome: string }>>`SELECT * FROM public.oak_schedule_configure(${id}::uuid,'availability',NULL,NULL,${JSON.stringify(payload)}::jsonb)`);
      expect(rows[0]?.outcome).toBe("INVALID");
    }
    expect(await fixture.admin.schedulingOperation.count()).toBe(1);
    expect(await fixture.admin.auditLog.count()).toBe(1);
  });

  it("permits one concurrent identical create and preserves its exact operation replay", async () => {
    const coach = await create("coach"); const from = new Date(Date.now() + 86_400_000); from.setUTCHours(1, 0, 0, 0);
    const payload = { coachId: coach.record.id, startsAt: from.toISOString(), endsAt: new Date(from.getTime() + 3_600_000).toISOString() };
    const inputs = [0, 1].map(() => ({ ...payload, operationId: operation() }));
    const outcomes = await Promise.allSettled(inputs.map(input => asAdmin(tx => createSchedulingAvailability(tx, input)).then(own)));
    expect(outcomes.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find(row => row.status === "rejected")).toMatchObject({ reason: { code: "SCHEDULE_CONFLICT" } });
    const winner = outcomes.findIndex(row => row.status === "fulfilled");
    const receipt = await asAdmin(tx => createSchedulingAvailability(tx, inputs[winner]!));
    expect(outcomes[winner]).toMatchObject({ status: "fulfilled", value: receipt });
    expect(await fixture.admin.schedulingAvailability.count()).toBe(1);
    const other = await create("coach", "Another synthetic coach");
    own(await asAdmin(tx => createSchedulingAvailability(tx, { ...payload, coachId: other.record.id, operationId: operation() })));
    expect(await fixture.admin.schedulingAvailability.count()).toBe(2);
  });
});
