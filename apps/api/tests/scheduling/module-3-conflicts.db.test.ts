import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "./helpers.js";

const fixture = createSecurityDatabase(); const rollback = new Error("Rollback conflict fixtures");
type Source = Awaited<ReturnType<typeof schedulingFixture>>;
async function evaluation(tx: Prisma.TransactionClient, source: Source, start: Date, id = randomUUID()) {
  const end = new Date(start.getTime() + 60 * 60_000);
  await tx.$executeRaw`INSERT INTO public.module_3_sessions(id,age_band_id,age_band_version,coach_id,area_id,starts_at,ends_at,
    capacity,display_snapshot,created_by,updated_by) VALUES(${id}::uuid,${source.band.id}::uuid,1,${source.coach.id}::uuid,${source.area.id}::uuid,
    ${start},${end},10,${JSON.stringify({ coachName: source.coach.displayName, areaName: source.area.displayName })}::jsonb,
    ${fixture.actor.id}::uuid,${fixture.actor.id}::uuid)`;
}
async function trial(tx: Prisma.TransactionClient, start: Date) {
  await tx.$executeRaw`INSERT INTO public.trial_slots(id,starts_at,ends_at,capacity,active)
    VALUES(${randomUUID()}::uuid,${start},${new Date(start.getTime() + 60 * 60_000)},10,true)`;
}
async function rejectOverlap(tx: Prisma.TransactionClient, work: () => Promise<unknown>) {
  await tx.$executeRaw`SAVEPOINT overlap_test`;
  await expect(work()).rejects.toMatchObject({ meta: { code: "23P01" } });
  await tx.$executeRaw`ROLLBACK TO SAVEPOINT overlap_test`;
}

describe("reciprocal Module 3 booking conflicts", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());
  it("blocks an evaluation overlapping an existing Group class and permits adjacency", async () => {
    const source = await schedulingFixture(fixture);
    await expect(fixture.admin.$transaction(async tx => {
      await rejectOverlap(tx, () => evaluation(tx, source, source.session.startsAt));
      await evaluation(tx, source, source.session.endsAt);
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it("blocks Group changes into a held evaluation interval", async () => {
    const source = await schedulingFixture(fixture); const startsAt = new Date(source.session.endsAt.getTime() + 60_000);
    await expect(fixture.admin.$transaction(async tx => {
      await evaluation(tx, source, startsAt);
      await rejectOverlap(tx, () => tx.$executeRaw`UPDATE public.group_training_sessions
        SET "startsAt"=${startsAt},"endsAt"=${new Date(startsAt.getTime() + 90 * 60_000)},version=version+1
        WHERE id=${source.session.id}::uuid`);
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it.each([true, false])("blocks trial/evaluation overlap in either creation order (trial first: %s)", async trialFirst => {
    const source = await schedulingFixture(fixture); const startsAt = new Date(source.session.endsAt.getTime() + 60_000);
    await expect(fixture.admin.$transaction(async tx => {
      if (trialFirst) {
        await trial(tx, startsAt); await rejectOverlap(tx, () => evaluation(tx, source, startsAt));
      } else {
        await evaluation(tx, source, startsAt); await rejectOverlap(tx, () => trial(tx, startsAt));
      }
      throw rollback;
    })).rejects.toBe(rollback);
  });
  it("serializes competing evaluation inserts so only one overlapping booking commits", async () => {
    const source = await schedulingFixture(fixture); const startsAt = new Date(source.session.endsAt.getTime() + 60_000);
    const ids = [randomUUID(), randomUUID()];
    try {
      const results = await Promise.allSettled(ids.map(id => fixture.admin.$transaction(tx => evaluation(tx, source, startsAt, id))));
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
      expect(await fixture.admin.$queryRaw<Array<{ count: number }>>`SELECT count(*)::int AS count FROM public.module_3_sessions WHERE id=ANY(${ids}::uuid[])`)
        .toEqual([{ count: 1 }]);
    } finally {
      // These exact IDs were generated above; no discovered or name-matched rows are adopted/deleted.
      await fixture.admin.$executeRaw`DELETE FROM public.module_3_sessions WHERE id=ANY(${ids}::uuid[])`;
    }
  });
});
