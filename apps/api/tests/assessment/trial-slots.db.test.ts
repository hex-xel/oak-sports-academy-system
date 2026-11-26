import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { createSecurityDatabase } from "../helpers/db.js";

const fixture = createSecurityDatabase();
const slots: string[] = [];
const startsAt = new Date(Date.now() + 7 * 86_400_000);
const endsAt = new Date(startsAt.getTime() + 90 * 60_000);

async function save(tx: Prisma.TransactionClient, id: string, operation: string, version = 0, capacity = 10) {
  return tx.$queryRaw<Array<{ outcome: string; new_version: number | null }>>`
    SELECT * FROM public.oak_trial_slot_save(
      ${id}::uuid,${operation}::uuid,${version}::integer,
      ${startsAt}::timestamptz,${endsAt}::timestamptz,${capacity}::integer,true)
  `;
}

describe("dated trial slot database boundary", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterEach(async () => {
    for (const id of slots.splice(0)) {
      await fixture.admin.$executeRaw`DELETE FROM public.trial_slot_operations WHERE slot_id=${id}::uuid`;
      await fixture.admin.$executeRaw`DELETE FROM public.trial_slots WHERE id=${id}::uuid`;
    }
  });
  afterAll(() => fixture.close());

  it("saves, replays unchanged operations, rejects changed retries and stale versions", async () => {
    const id = randomUUID();
    slots.push(id);
    const operation = randomUUID();
    expect(await fixture.asUser(fixture.actor.id, tx => save(tx, id, operation))).toEqual([{ outcome: "OK", new_version: 1 }]);
    expect(await fixture.asUser(fixture.actor.id, tx => save(tx, id, operation))).toEqual([{ outcome: "REPLAY", new_version: 1 }]);
    expect((await fixture.asUser(fixture.actor.id, tx => save(tx, id, operation, 0, 9)))[0]?.outcome).toBe("CONFLICT");
    expect((await fixture.asUser(fixture.actor.id, tx => save(tx, id, randomUUID(), 0)))[0]?.outcome).toBe("CONFLICT");
    expect(await fixture.asUser(fixture.actor.id, tx => save(tx, id, randomUUID(), 1, 2))).toEqual([{ outcome: "OK", new_version: 2 }]);
  });

  it("rejects overlapping slots but permits adjacent starts", async () => {
    const first = randomUUID(); const second = randomUUID();
    slots.push(first, second);
    await fixture.asUser(fixture.actor.id, tx => save(tx, first, randomUUID()));
    await expect(fixture.asUser(fixture.actor.id, tx => save(tx, second, randomUUID())))
      .rejects.toMatchObject({meta: {code: "23P01"}});
    await fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`
      SELECT * FROM public.oak_trial_slot_save(${second}::uuid,${randomUUID()}::uuid,0,
        ${endsAt}::timestamptz,${new Date(endsAt.getTime()+60*60_000)}::timestamptz,10,true)`);
    await expect(fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`
      SELECT * FROM public.oak_trial_slot_save(${second}::uuid,${randomUUID()}::uuid,1,
        ${startsAt}::timestamptz,${endsAt}::timestamptz,10,true)`))
      .rejects.toMatchObject({meta: {code: "23P01"}});
  });

  it("rejects ordinary Students and invalid capacity at the SQL boundary", async () => {
    const id = randomUUID();
    slots.push(id);
    expect((await fixture.asUser(fixture.alice.id, tx => save(tx, id, randomUUID())))[0]?.outcome).toBe("FORBIDDEN");
    expect((await fixture.asUser(fixture.actor.id, tx => save(tx, id, randomUUID(), 0, 11)))[0]?.outcome).toBe("INVALID");
    expect((await fixture.asUser(fixture.actor.id, tx => save(tx, id, randomUUID(), 0, 0)))[0]?.outcome).toBe("INVALID");
  });

  it("allows one winner for concurrent edits of the same version", async () => {
    const id = randomUUID();
    slots.push(id);
    await fixture.asUser(fixture.actor.id, tx => save(tx, id, randomUUID()));
    const results = await Promise.all([
      fixture.asUser(fixture.actor.id, tx => save(tx, id, randomUUID(), 1, 5)),
      fixture.asUser(fixture.actor.id, tx => save(tx, id, randomUUID(), 1, 6)),
    ]);
    expect(results.map(rows => rows[0]?.outcome).sort()).toEqual(["CONFLICT", "OK"]);
  });
});
