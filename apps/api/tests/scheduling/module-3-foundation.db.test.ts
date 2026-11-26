import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "./helpers.js";
import { checkModule3SchedulingSecurity } from "../../scripts/helpers/module-3-scheduling-security.js";

const fixture = createSecurityDatabase();
async function insert(tx: Prisma.TransactionClient, source: Awaited<ReturnType<typeof schedulingFixture>>, capacity: number, published = false) {
  const startsAt = new Date(source.session.endsAt.getTime() + 60_000);
  const endsAt = new Date(startsAt.getTime() + 90 * 60_000);
  return tx.$executeRaw`INSERT INTO public.module_3_sessions
    (id,age_band_id,age_band_version,coach_id,area_id,starts_at,ends_at,capacity,state,published_at,display_snapshot,created_by,updated_by)
    VALUES(${randomUUID()}::uuid,${source.band.id}::uuid,1,${source.coach.id}::uuid,${source.area.id}::uuid,
      ${startsAt},${endsAt},${capacity}::integer,${published ? "PUBLISHED" : "DRAFT"},
      ${published ? new Date() : null}::timestamptz,
      ${JSON.stringify({ coachName: source.coach.displayName, areaName: source.area.displayName })}::jsonb,
      ${fixture.actor.id}::uuid,${fixture.actor.id}::uuid)`;
}

describe("Module 3 evaluation scheduling closed foundation", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());
  it("keeps session/member/operation tables private and only grants the reviewed candidate read", async () => {
    await checkModule3SchedulingSecurity(fixture.runtime, "oak_api_test");
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.module_3_sessions`).rejects.toThrow();
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.module_3_session_members`).rejects.toThrow();
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.module_3_schedule_operations`).rejects.toThrow();
  });
  it("rejects Student candidate reads and does not list unqualified applicants", async () => {
    await schedulingFixture(fixture);
    expect(await fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`SELECT * FROM public.oak_module_3_schedule_candidates(NULL,20)`)).toEqual([]);
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`SELECT * FROM public.oak_module_3_schedule_candidates(NULL,20)`)).rejects.toThrow();
    await expect(fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`SELECT * FROM public.oak_module_3_schedule_candidates(NULL,52)`)).rejects.toThrow();
  });
  it.each([2, 11])("refuses capacity %i without leaving a fixture session", async capacity => {
    const source = await schedulingFixture(fixture);
    await expect(fixture.admin.$transaction(tx => insert(tx, source, capacity))).rejects.toThrow();
    expect(await fixture.admin.$queryRaw`SELECT id FROM public.module_3_sessions`).toEqual([]);
  });
  it("allows a below-minimum draft without changing packages or attendance", async () => {
    const source = await schedulingFixture(fixture);
    const before = await fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } });
    const rollback = new Error("Rollback structural evaluation draft");
    await expect(fixture.admin.$transaction(async tx => {
      await insert(tx, source, 10); await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
      throw rollback;
    })).rejects.toBe(rollback);
    expect(await fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } })).toEqual(before);
    expect(await fixture.admin.attendanceRecord.count()).toBe(0);
  });
  it("rejects publishing below three participants at the deferred boundary", async () => {
    const source = await schedulingFixture(fixture);
    await expect(fixture.admin.$transaction(async tx => {
      await insert(tx, source, 10, true); await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
    })).rejects.toThrow();
    expect(await fixture.admin.$queryRaw`SELECT id FROM public.module_3_sessions`).toEqual([]);
  });
});
