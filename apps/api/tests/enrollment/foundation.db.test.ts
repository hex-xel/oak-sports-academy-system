import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { enrollmentFixture } from "./helpers.js";

const fixture = createSecurityDatabase();
function payment(userId: string, checkoutId: string, amount: number, reference = "DEMO-FOUNDATION-1") {
  return { userId, checkoutId, amountSentCentavos: amount, method: "GCASH" as const,
    reference, canonicalReference: reference.toUpperCase(), operationId: randomUUID(), payloadHash: "d".repeat(64) };
}

describe("enrollment foundation constraints and restricted grants", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterAll(() => fixture.close());

  it("reads only own checkout/payment rows without application filters, with no direct runtime writes", async () => {
    const alice = await enrollmentFixture(fixture, fixture.alice.id);
    const bob = await enrollmentFixture(fixture, fixture.bob.id, true);
    const own = await fixture.admin.enrollmentPayment.create({ data: payment(fixture.alice.id, alice.checkout.id, 649900) });
    await fixture.admin.enrollmentPayment.create({ data: payment(fixture.bob.id, bob.checkout.id, 399900, "DEMO-FOUNDATION-2") });
    await fixture.asUser(fixture.alice.id, async tx => {
      expect((await tx.enrollmentCheckout.findMany()).map(row => row.id)).toEqual([alice.checkout.id]);
      expect((await tx.enrollmentPayment.findMany()).map(row => row.id)).toEqual([own.id]);
      expect(await tx.enrollmentCheckout.findUnique({ where: { id: bob.checkout.id } })).toBeNull();
    });
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$executeRaw`
      UPDATE public.enrollment_payments SET version=2 WHERE id=${own.id}::uuid`)).rejects.toThrow();
    expect(await fixture.runtime.enrollmentCheckout.count()).toBe(0);
    expect(await fixture.runtime.enrollmentPayment.count()).toBe(0);
  });

  it("prevents runtime table writes and hides provider metadata", async () => {
    const rows = await fixture.runtime.$queryRaw<Array<{ writes: boolean; reads: boolean }>>`
      SELECT has_table_privilege(current_user,'public.enrollment_payments','INSERT,UPDATE,DELETE,TRUNCATE') AS writes,
        has_table_privilege(current_user,'public.payment_outcome_deliveries','SELECT') AS reads`;
    expect(rows).toEqual([{ writes: false, reads: false }]);
  });

  it("keeps every enrollment table behind RLS and the restricted function owner", async () => {
    const tables = ["training_offers", "enrollment_checkouts", "enrollment_payments", "student_enrollments",
      "package_entitlements", "payment_outcomes", "payment_outcome_deliveries"];
    const rows = await fixture.runtime.$queryRaw<Array<{ name: string; rls: boolean; writes: boolean; reads: boolean; owner: boolean; exposed: boolean }>>`
      SELECT c.relname AS name,c.relrowsecurity AS rls,
        has_table_privilege(current_user,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS writes,
        has_table_privilege(current_user,c.oid,'SELECT') AS reads,
        pg_has_role(current_user,c.relowner,'MEMBER') AS owner,
        (EXISTS(SELECT 1 FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) acl WHERE acl.grantee=0)
          OR EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role')
            AND has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'))) AS exposed
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=ANY(${tables}::text[])`;
    expect(rows).toHaveLength(tables.length);
    for (const row of rows) expect(row).toEqual({ name: row.name, rls: true, writes: false,
      reads: row.name !== "payment_outcome_deliveries", owner: false, exposed: false });
    const owners = await fixture.runtime.$queryRaw<Array<{ safe: boolean }>>`
      SELECT NOT (r.rolcanlogin OR r.rolinherit OR r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication)
        AND NOT pg_has_role(current_user,r.oid,'MEMBER')
        AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)
        AND NOT has_schema_privilege(r.oid,'public','CREATE') AS safe
      FROM pg_roles r WHERE r.rolname='oak_enrollment_owner'`;
    expect(owners).toEqual([{ safe: true }]);
  });

  it("exposes only session-checking functions with fixed paths and no public/platform execution", async () => {
    const names = ["oak_enrollment_student", "oak_enrollment_audit", "oak_enrollment_offers", "oak_enrollment_checkout", "oak_enrollment_submit",
      "oak_package_month_end", "oak_payment_audit", "oak_payment_decide", "oak_payment_delivery_intent", "oak_payment_delivery_status",
      "oak_payment_delivery_claim", "oak_payment_delivery_result", "oak_training_offers", "oak_training_fee",
      "oak_payment_receipt_stage", "oak_enrollment_submit_with_receipt"];
    const privateHelpers = ["oak_enrollment_student", "oak_enrollment_audit", "oak_payment_audit", "oak_payment_delivery_intent"];
    const rows = await fixture.runtime.$queryRaw<Array<{ name: string; owner: string; fixed: boolean; definer: boolean; executable: boolean; exposed: boolean }>>`
      SELECT p.proname AS name,pg_get_userbyid(p.proowner) AS owner,
        coalesce('search_path=pg_catalog, pg_temp'=ANY(p.proconfig),false) AS fixed,p.prosecdef AS definer,
        has_function_privilege(current_user,p.oid,'EXECUTE') AS executable,
        (EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
          LEFT JOIN pg_roles grantee ON grantee.oid=acl.grantee
          WHERE acl.privilege_type='EXECUTE' AND (acl.grantee=0 OR grantee.rolname IN('anon','authenticated','service_role')))
          OR EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN('anon','authenticated','service_role')
            AND has_function_privilege(r.oid,p.oid,'EXECUTE'))) AS exposed
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname=ANY(${names}::text[])`;
    expect(rows).toHaveLength(names.length);
    for (const row of rows) expect(row).toEqual({ name: row.name, owner: "oak_enrollment_owner", fixed: true,
      definer: !privateHelpers.includes(row.name) && row.name !== "oak_package_month_end",
      executable: !privateHelpers.includes(row.name) && row.name !== "oak_enrollment_submit", exposed: false });
  });

  it("enforces exact amount and matching checkout ownership at the FK boundary", async () => {
    const alice = await enrollmentFixture(fixture, fixture.alice.id);
    await expect(fixture.admin.enrollmentPayment.create({ data: payment(fixture.alice.id, alice.checkout.id, 1) })).rejects.toThrow();
    await expect(fixture.admin.enrollmentPayment.create({ data: payment(fixture.bob.id, alice.checkout.id, 649900) })).rejects.toThrow();
    expect(await fixture.admin.enrollmentPayment.count()).toBe(0);
  });

  it("reserves references globally across methods/rejections and permits only one Pending per Student", async () => {
    const alice = await enrollmentFixture(fixture, fixture.alice.id);
    const bob = await enrollmentFixture(fixture, fixture.bob.id, true);
    const first = await fixture.admin.enrollmentPayment.create({ data: payment(fixture.alice.id, alice.checkout.id, 649900) });
    await expect(fixture.admin.enrollmentPayment.create({ data: payment(fixture.alice.id, alice.checkout.id, 649900, "OTHER-REF") })).rejects.toThrow();
    await expect(fixture.admin.enrollmentPayment.create({ data: { ...payment(fixture.bob.id, bob.checkout.id, 399900, "demo-foundation-1"), method: "QR_PH" } })).rejects.toThrow();
    await fixture.admin.enrollmentPayment.update({ where: { id: first.id }, data: {
      status: "REJECTED", version: 2, decisionOperationId: randomUUID(), decisionHash: "e".repeat(64),
      decidedBy: fixture.actor.id, decidedAt: new Date(),
    } });
    await expect(fixture.admin.enrollmentPayment.create({ data: payment(fixture.bob.id, bob.checkout.id, 399900) })).rejects.toThrow();
    await fixture.admin.enrollmentPayment.create({ data: payment(fixture.alice.id, alice.checkout.id, 649900, "NEW-REF") });
    await expect(fixture.admin.enrollmentPayment.update({ where: { id: first.id }, data: { status: "CONFIRMED" } })).rejects.toThrow();
  });

  it("freezes checkout terms even when the current offer fee changes", async () => {
    const alice = await enrollmentFixture(fixture, fixture.alice.id);
    await fixture.admin.trainingOffer.update({ where: { id: alice.offer.id }, data: { amountDueCentavos: 650000, version: 2 } });
    await expect(fixture.admin.enrollmentCheckout.update({ where: { id: alice.checkout.id }, data: { amountDueCentavos: 650000 } })).rejects.toThrow();
    expect((await fixture.admin.enrollmentCheckout.findUniqueOrThrow({ where: { id: alice.checkout.id } })).amountDueCentavos).toBe(649900);
  });

  it("cannot create a grant/enrollment/outcome from a Pending payment", async () => {
    const alice = await enrollmentFixture(fixture, fixture.alice.id);
    const pending = await fixture.admin.enrollmentPayment.create({ data: payment(fixture.alice.id, alice.checkout.id, 649900) });
    await expect(fixture.admin.studentEnrollment.create({ data: {
      userId: fixture.alice.id, applicationId: alice.application.id, paymentId: pending.id,
    } })).rejects.toThrow();
    await expect(fixture.admin.paymentOutcome.create({ data: {
      userId: fixture.alice.id, paymentId: pending.id, status: "CONFIRMED",
    } })).rejects.toThrow();
    expect(await fixture.admin.packageEntitlement.count()).toBe(0);
  });

  it.each([
    ["2027-01-31T02:00:00.000Z", "2027-02-28T02:00:00.000Z"],
    ["2028-01-31T02:00:00.000Z", "2028-02-29T02:00:00.000Z"],
  ])("stores a single confirmation-time month-end grant %s", async (start, end) => {
    const alice = await enrollmentFixture(fixture, fixture.alice.id);
    const p = await fixture.admin.enrollmentPayment.create({ data: payment(fixture.alice.id, alice.checkout.id, 649900) });
    await fixture.admin.enrollmentPayment.update({ where: { id: p.id }, data: {
      status: "CONFIRMED", version: 2, decisionOperationId: randomUUID(), decisionHash: "e".repeat(64),
      decidedBy: fixture.actor.id, decidedAt: new Date(start),
    } });
    const enrollment = await fixture.admin.studentEnrollment.create({ data: {
      userId: fixture.alice.id, applicationId: alice.application.id, paymentId: p.id,
    } });
    await expect(fixture.admin.packageEntitlement.create({ data: {
      userId: fixture.alice.id, enrollmentId: enrollment.id, startsAt: new Date(start),
      endsAt: new Date(new Date(start).getTime() + 30 * 86400000),
    } })).rejects.toThrow();
    const grant = await fixture.admin.packageEntitlement.create({ data: {
      userId: fixture.alice.id, enrollmentId: enrollment.id, startsAt: new Date(start), endsAt: new Date(end),
    } });
    expect(grant.totalSessions).toBe(10);
    expect(grant.usedSessions).toBe(0);
    await expect(fixture.admin.packageEntitlement.create({ data: {
      userId: fixture.alice.id, enrollmentId: enrollment.id, startsAt: new Date(start), endsAt: new Date(end),
    } })).rejects.toThrow();
  });
});
