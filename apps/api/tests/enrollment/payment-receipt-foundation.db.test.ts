import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { enrollmentFixture } from "./helpers.js";

const fixture = createSecurityDatabase();
async function insert(userId: string, checkoutId: string, amount: number, width = 400, height = 400) {
  const id = randomUUID(); const operation = randomUUID(); const key = `${userId}/${id}.png`;
  await fixture.admin.$executeRaw`INSERT INTO public.payment_receipts
    (id,"operationId","userId","checkoutId","amountDueCentavos","objectKey","mimeType","byteSize",checksum,width,height)
    VALUES(${id}::uuid,${operation}::uuid,${userId}::uuid,${checkoutId}::uuid,${amount},${key},'image/png',5120,${"a".repeat(64)},${width},${height})`;
  return id;
}

describe("private payment receipt foundation without an upload workflow", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());

  it("limits reads to the own Student or Admin and denies direct runtime writes", async () => {
    const alice = await enrollmentFixture(fixture, fixture.alice.id);
    const bob = await enrollmentFixture(fixture, fixture.bob.id, true);
    const own = await insert(fixture.alice.id, alice.checkout.id, 649900);
    const foreign = await insert(fixture.bob.id, bob.checkout.id, 399900);
    await fixture.asUser(fixture.alice.id, async tx => {
      expect(await tx.$queryRaw`SELECT id FROM public.payment_receipts`).toEqual([{ id: own }]);
    });
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$executeRaw`UPDATE public.payment_receipts SET state='READY' WHERE id=${own}::uuid`)).rejects.toThrow();
    await fixture.asUser(fixture.bob.id, async tx => {
      expect(await tx.$queryRaw`SELECT id FROM public.payment_receipts`).toEqual([{ id: foreign }]);
    });
    expect(await fixture.runtime.$queryRaw`SELECT id FROM public.payment_receipts`).toEqual([]);
    await fixture.asUser(fixture.actor.id, async tx => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM public.payment_receipts`;
      expect(rows.map(row => row.id).sort()).toEqual([own, foreign].sort());
    });
  });

  it("binds metadata to an exact owned checkout and frozen amount", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    await expect(insert(fixture.bob.id, seed.checkout.id, 649900)).rejects.toThrow();
    await expect(insert(fixture.alice.id, seed.checkout.id, 649901)).rejects.toThrow();
    await expect(insert(fixture.alice.id, seed.checkout.id, 649900, 399)).rejects.toThrow();
    await expect(insert(fixture.alice.id, seed.checkout.id, 649900, 8192, 8192)).rejects.toThrow();
    expect(await fixture.admin.$queryRaw`SELECT id FROM public.payment_receipts`).toEqual([]);
  });

  it("keeps image identity immutable and makes Ready evidence terminal", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const id = await insert(fixture.alice.id, seed.checkout.id, 649900);
    await expect(fixture.admin.$executeRaw`UPDATE public.payment_receipts SET checksum=${"b".repeat(64)} WHERE id=${id}::uuid`).rejects.toThrow();
    await expect(fixture.admin.$executeRaw`UPDATE public.payment_receipts SET state='READY' WHERE id=${id}::uuid`).rejects.toThrow();
    await fixture.admin.$executeRaw`UPDATE public.payment_receipts SET state='READY',"readyAt"=clock_timestamp() WHERE id=${id}::uuid`;
    await expect(fixture.admin.$executeRaw`UPDATE public.payment_receipts SET state='PENDING',"readyAt"=NULL WHERE id=${id}::uuid`).rejects.toThrow();
    await expect(fixture.admin.$executeRaw`UPDATE public.payment_receipts SET "objectKey"='foreign/key.png' WHERE id=${id}::uuid`).rejects.toThrow();
  });
});
