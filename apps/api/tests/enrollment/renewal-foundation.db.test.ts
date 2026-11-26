import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";

const fixture = createSecurityDatabase();
const { source, rollback, quote, claim, activate } = renewalFoundationFixture(fixture);

describe("closed renewal quote and successor financial foundation", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());

  it("closes new tables/default initializer and keeps global financial indexes across purposes", async () => {
    const names = ["enrollment_current_package", "renewal_checkout_context", "renewal_activations"];
    const rows = await fixture.runtime.$queryRaw<Array<{ name: string; rls: boolean; accessible: boolean; exposed: boolean }>>`
      SELECT c.relname AS name,c.relrowsecurity AS rls,has_table_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS accessible,
       (EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee=0) OR
        EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))) AS exposed
      FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY(${names}::text[])`;
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toEqual({ name: row.name, rls: true, accessible: false, exposed: false });
    const defaults = await fixture.runtime.$queryRaw<Array<{ allowed: boolean }>>`SELECT has_function_privilege(current_user,'public.oak_renewal_offer_defaults()','EXECUTE') AS allowed`;
    expect(defaults).toEqual([{ allowed: false }]);
    const consistency = await fixture.runtime.$queryRaw<Array<{ owner: string; definer: boolean; fixed: boolean; allowed: boolean }>>`
      SELECT pg_get_userbyid(p.proowner) AS owner,p.prosecdef AS definer,
        coalesce('search_path=pg_catalog, pg_temp'=ANY(p.proconfig),false) AS fixed,
        (has_function_privilege(current_user,p.oid,'EXECUTE') OR EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role') AND has_function_privilege(r.oid,p.oid,'EXECUTE'))) AS allowed
      FROM pg_proc p WHERE p.oid='public.oak_check_renewal_consistency()'::regprocedure`;
    expect(consistency).toEqual([{ owner: "oak_enrollment_owner", definer: true, fixed: true, allowed: false }]);
    const indexes = await fixture.runtime.$queryRaw<Array<{ name: string; definition: string }>>`SELECT indexname AS name,indexdef AS definition FROM pg_indexes WHERE schemaname='public' AND indexname IN('payment_one_pending_per_student','enrollment_payments_canonicalReference_key')`;
    expect(indexes).toHaveLength(2);
    for (const index of indexes) { expect(index.definition).toContain("UNIQUE"); expect(index.definition).not.toContain("purpose"); }
  });

  it("initializes approved renewal quote defaults privately without altering first terms", async () => {
    const seed = await source(); const first = await fixture.admin.enrollmentCheckout.findUniqueOrThrow({ where: { id: seed.checkoutId } });
    await rollback(async tx => {
      await tx.$executeRaw`SET LOCAL ROLE oak_enrollment_owner`;
      await tx.$executeRaw`SELECT public.oak_renewal_offer_defaults()`;
      const offers = await tx.$queryRaw<Array<{ amount: number; enabled: boolean; uniform: boolean }>>`SELECT "amountDueCentavos" AS amount,enabled,"includesUniform" AS uniform FROM public.training_offers WHERE purpose='RENEWAL'`;
      expect(offers).toHaveLength(4);
      for (const row of offers) expect(row).toEqual({ amount: 399900, enabled: true, uniform: false });
    });
    expect(await fixture.admin.enrollmentCheckout.findUniqueOrThrow({ where: { id: seed.checkoutId } })).toEqual(first);
  });

  it("initializes first authority and freezes quote choices/fee independently of prospective fees", async () => {
    const seed = await source();
    expect(await fixture.admin.$queryRaw`SELECT "entitlementId","cycleNumber",version FROM public.enrollment_current_package WHERE "enrollmentId"=${seed.enrollmentId}::uuid`)
      .toEqual([{ entitlementId: seed.grantId, cycleNumber: 0, version: 1 }]);
    await rollback(async tx => {
      const q = await quote(tx, seed);
      await tx.$executeRaw`UPDATE public.training_offers SET "amountDueCentavos"=400000,version=version+1,"updatedAt"=now() WHERE id=${q.offerId}::uuid`;
      expect(await tx.$queryRaw`SELECT "amountDueCentavos",frequency,availability,"includesUniform" FROM public.enrollment_checkouts WHERE id=${q.id}::uuid`)
        .toEqual([{ amountDueCentavos: 399900, frequency: 3, availability: "weekend", includesUniform: false }]);
    });
  });

  it("rejects missing context, wrong module and stale progression snapshots", async () => {
    const seed = await source();
    for (const options of [{ skipContext: true }, { module: 2 }, { progressVersion: 2 }, { predecessorId: randomUUID() }]) {
      await expect(rollback(async tx => { await quote(tx, seed, options); })).rejects.toThrow();
    }
  });

  it("enforces same-purpose ownership/exact amount and mandatory Ready evidence", async () => {
    const seed = await source();
    for (const options of [{ amount: 1 }, { purpose: "FIRST" }, { evidence: false }]) {
      await expect(rollback(async tx => { const q = await quote(tx, seed); await claim(tx, q, options); })).rejects.toThrow();
    }
  });

  it("reserves first references globally against renewal methods", async () => {
    const seed = await source();
    await expect(rollback(async tx => {
      const q = await quote(tx, seed);
      await claim(tx, q, { reference: seed.reference.toLowerCase(), method: "QR_PH" });
    })).rejects.toMatchObject({ code: "P2010", meta: { code: "23505" } });
  });

  it("shares one Pending boundary and retains rejected first-reference reservations", async () => {
    const seed = await source();
    await expect(rollback(async tx => {
      const q = await quote(tx, seed);
      await claim(tx, { id: seed.checkoutId, userId: seed.userId, offerId: "unused", amount: 649900 }, { purpose: "FIRST" });
      await claim(tx, q);
    })).rejects.toMatchObject({ code: "P2010", meta: { code: "23505" } });
    await expect(rollback(async tx => {
      const q = await quote(tx, seed); const ref = `RESERVED-${randomUUID()}`;
      const first = await claim(tx, { id: seed.checkoutId, userId: seed.userId, offerId: "unused", amount: 649900 }, { purpose: "FIRST", reference: ref });
      await tx.$executeRaw`UPDATE public.enrollment_payments SET status='REJECTED',version=2,"decisionOperationId"=${randomUUID()}::uuid,"decisionHash"=${"e".repeat(64)},"decidedBy"=${fixture.actor.id}::uuid,"decidedAt"=now() WHERE id=${first}::uuid`;
      await claim(tx, q, { reference: ref.toLowerCase(), method: "QR_PH" });
    })).rejects.toMatchObject({ code: "P2010", meta: { code: "23505" } });
  });

  it("binds confirmation, successor and pointer atomically while retaining original paid history", async () => {
    const seed = await source(); const before = await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.grantId } });
    await rollback(async tx => {
      const q = await quote(tx, seed); const paymentId = await claim(tx, q); const result = await activate(tx, seed, q, paymentId);
      expect(await tx.$queryRaw`SELECT "entitlementId",version FROM public.enrollment_current_package WHERE "enrollmentId"=${seed.enrollmentId}::uuid`)
        .toEqual([{ entitlementId: result.next, version: 2 }]);
      expect(await tx.packageEntitlement.findUniqueOrThrow({ where: { id: seed.grantId } })).toEqual(before);
      expect(await tx.packageEntitlement.count({ where: { enrollmentId: seed.enrollmentId } })).toBe(2);
      // Force deferred checks after private writer authority has ended, as at an
      // RPC return. The fixture already verified this exact restricted local role.
      await tx.$executeRaw`SET LOCAL ROLE oak_api_test`;
    });
    expect(await fixture.admin.packageEntitlement.count({ where: { enrollmentId: seed.enrollmentId } })).toBe(1);
  });

  it("rejects pointer rollback, immutable quote/activation edits and confirmation without a successor", async () => {
    const seed = await source();
    for (const action of ["pointer", "context", "activation", "missing-successor"] as const) {
      await expect(rollback(async tx => {
        const q = await quote(tx, seed); const paymentId = await claim(tx, q);
        if (action === "missing-successor") {
          await tx.$executeRaw`UPDATE public.enrollment_payments SET status='CONFIRMED',version=2,"decisionOperationId"=${randomUUID()}::uuid,"decisionHash"=${"f".repeat(64)},"decidedBy"=${fixture.actor.id}::uuid,"decidedAt"=now() WHERE id=${paymentId}::uuid`;
          return;
        }
        const saved = await activate(tx, seed, q, paymentId);
        if (action === "pointer") await tx.$executeRaw`UPDATE public.enrollment_current_package SET "entitlementId"=${seed.grantId}::uuid,"cycleNumber"=0,version=1 WHERE "enrollmentId"=${seed.enrollmentId}::uuid`;
        else if (action === "context") await tx.$executeRaw`UPDATE public.renewal_checkout_context SET "progressVersion"=2 WHERE "checkoutId"=${q.id}::uuid`;
        else await tx.$executeRaw`UPDATE public.renewal_activations SET receipt='{}'::jsonb WHERE id=${saved.id}::uuid`;
      })).rejects.toThrow();
    }
  });
});
