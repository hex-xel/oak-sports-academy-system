import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { payableEnrollmentFixture as enrollmentFixture, readyReceiptFixture } from "./helpers.js";
import { submitPayment } from "../../src/modules/enrollment/enrollment.service.js";
import { decidePayment, getAdminPayment, listAdminPayments } from "../../src/modules/payments/payment.service.js";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";
import type { DecideEnrollmentPaymentRequest, PaymentDestinationSnapshot } from "@oak/shared";

const fixture = createSecurityDatabase({ concurrency: true });
const destination: PaymentDestinationSnapshot = { mode: "synthetic",
  gcash: { payeeName: "Synthetic Fixture Payee", assetVersion: "a".repeat(64) },
  qrPh: { payeeName: "Synthetic Fixture Payee", assetVersion: "b".repeat(64) } };
const decision = (kind: "CONFIRM" | "REJECT" = "CONFIRM"): DecideEnrollmentPaymentRequest => ({
  operationId: randomUUID(), expectedVersion: 1, decision: kind, confirmed: true,
  ...(kind === "REJECT" ? { reason: "Synthetic transfer could not be verified" } : {}),
});

async function pending(bob = false) {
  const userId = bob ? fixture.bob.id : fixture.alice.id;
  const seed = await enrollmentFixture(fixture, userId, bob);
  const input = { operationId: randomUUID(), checkoutId: seed.checkout.id, receiptId: seed.checkout.id,
    method: "qr_ph" as const, amountSentCentavos: bob ? 399900 : 649900, reference: `SYNTHETIC-${randomUUID()}` };
  const receipt = await fixture.asUser(userId, tx => submitPayment(tx, input, destination));
  return { ...seed, receipt, input, userId };
}
const decide = (id: string, input = decision()) => fixture.asUser(fixture.actor.id, tx => decidePayment(tx, id, input));

describe("Admin decision and atomic first activation on restricted runtime", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterAll(() => fixture.close());

  it("denies Student list/detail/decision and direct procedure even for own payment", async () => {
    const seed = await pending();
    for (const id of [fixture.alice.id, fixture.bob.id]) {
      await expect(fixture.asUser(id, tx => listAdminPayments(tx, {}))).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(fixture.asUser(id, tx => getAdminPayment(tx, seed.receipt.id))).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(fixture.asUser(id, tx => decidePayment(tx, seed.receipt.id, decision()))).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(fixture.asUser(id, tx => tx.$queryRaw`SELECT * FROM public.oak_payment_decide(
        ${seed.receipt.id}::uuid,${randomUUID()}::uuid,1,'CONFIRM',true,NULL)`)).rejects.toThrow();
    }
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.oak_payment_decide(
      ${seed.receipt.id}::uuid,${randomUUID()}::uuid,1,'CONFIRM',true,NULL)`).rejects.toThrow();
    expect(await fixture.admin.studentEnrollment.count()).toBe(0);
  });

  it("uses minimal account projection without broadening users RLS and paginates deterministically", async () => {
    const alice = await pending(); const bob = await pending(true);
    const page = await fixture.asUser(fixture.actor.id, tx => listAdminPayments(tx, { limit: 1, status: "Pending" }));
    expect(page.items).toHaveLength(1); expect(page.nextCursor).toBe(page.items[0]?.payment.id);
    const next = await fixture.asUser(fixture.actor.id, tx => listAdminPayments(tx, { limit: 1, cursor: page.nextCursor! }));
    expect(new Set([...page.items, ...next.items].map(item => item.payment.id)))
      .toEqual(new Set([alice.receipt.id, bob.receipt.id]));
    const detail = await fixture.asUser(fixture.actor.id, tx => getAdminPayment(tx, alice.receipt.id));
    expect(detail).toMatchObject({ student: { id: fixture.alice.id }, payment: { status: "Pending" },
      checkout: { amountDueCentavos: 649900, paidSessions: 8, bonusSessions: 2 }, grant: null });
    expect(JSON.stringify(detail)).not.toMatch(/payloadHash|decisionHash|canonicalReference|passwordHash|tokenHash/);
    const users = await fixture.asUser(fixture.actor.id, tx => tx.user.findMany({ select: { id: true } }));
    expect(users.map(user => user.id)).toEqual([fixture.actor.id]);
    await expect(fixture.asUser(fixture.actor.id, tx => getAdminPayment(tx, randomUUID()))).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("confirms once with frozen checkout, one grant10/used0, Enrolled, outcome and valid audit chain", async () => {
    const seed = await pending(); const input = decision();
    await fixture.admin.trainingOffer.update({ where: { id: seed.offer.id }, data: { amountDueCentavos: 700000, version: 2 } });
    const result = await decide(seed.receipt.id, input);
    expect(result).toMatchObject({ payment: { status: "Confirmed", version: 2 },
      checkout: { amountDueCentavos: 649900 }, grant: { totalSessions: 10, usedSessions: 0, remainingSessions: 10 } });
    expect(result.grant?.startsAt).toBe(result.payment.decidedAt);
    expect(await decide(seed.receipt.id, input)).toEqual(result);
    expect(await fixture.admin.studentEnrollment.count()).toBe(1);
    expect(await fixture.admin.packageEntitlement.count()).toBe(1);
    expect(await fixture.admin.paymentOutcome.count({ where: { status: "CONFIRMED" } })).toBe(1);
    expect(await fixture.admin.auditLog.count({ where: { action: "ENROLLMENT_PAYMENT_DECIDED" } })).toBe(1);
    expect(await fixture.admin.registrationApplication.findUnique({ where: { id: seed.application.id }, select: { status: true, version: true } }))
      .toEqual({ status: "ENROLLED", version: seed.application.version + 1 });
    expect((await fixture.admin.user.findUniqueOrThrow({ where: { id: seed.userId } })).status).toBe("ACTIVE");
    expect(verifyAuditChain(await fixture.admin.auditLog.findMany())).toMatchObject({ valid: true });
  });

  it("rejects without activation, keeps approval/reference reserved and permits a distinct new claim", async () => {
    const seed = await pending();
    const input = decision("REJECT");
    const result = await decide(seed.receipt.id, input);
    expect(result.payment.status).toBe("Rejected"); expect(result.grant).toBeNull();
    expect(await decide(seed.receipt.id, input)).toEqual(result);
    expect(await fixture.admin.studentEnrollment.count()).toBe(0);
    expect(await fixture.admin.packageEntitlement.count()).toBe(0);
    expect(await fixture.admin.paymentOutcome.count({ where: { status: "REJECTED" } })).toBe(1);
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { id: seed.application.id } })).status).toBe("APPROVED");
    const receiptId = await readyReceiptFixture(fixture, seed.checkout.id, randomUUID());
    await expect(fixture.asUser(seed.userId, tx => submitPayment(tx, { ...seed.input, receiptId, operationId: randomUUID(),
      reference: ` ${seed.input.reference.toLowerCase()} ` }, destination))).rejects.toMatchObject({ code: "PAYMENT_REFERENCE_UNAVAILABLE" });
    expect(await fixture.admin.paymentReceipt.findUnique({ where: { id: receiptId } })).toMatchObject({ paymentId: null });
    const next = await fixture.asUser(seed.userId, tx => submitPayment(tx, { ...seed.input, receiptId, operationId: randomUUID(),
      reference: `NEW-${randomUUID()}` }, destination));
    expect(next.status).toBe("Pending");
  });

  it("refuses stale, changed, cross-target operations and terminal reversal", async () => {
    const alice = await pending(); const bob = await pending(true); const input = decision();
    await expect(decide(alice.receipt.id, { ...input, expectedVersion: 2 })).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await decide(alice.receipt.id, input);
    for (const changed of [{ ...input, decision: "REJECT" as const }, { ...input, reason: "Changed" }, decision()]) {
      await expect(decide(alice.receipt.id, changed)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    }
    await expect(decide(bob.receipt.id, input)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await expect(decide(randomUUID())).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await fixture.admin.studentEnrollment.count()).toBe(1);
  });

  it("serializes duplicate confirms and conflicting confirm-versus-reject races", async () => {
    const alice = await pending(); const same = decision();
    const duplicates = await Promise.all([decide(alice.receipt.id, same), decide(alice.receipt.id, same)]);
    expect(duplicates[0]).toEqual(duplicates[1]);
    const bob = await pending(true);
    const results = await Promise.allSettled([decide(bob.receipt.id), decide(bob.receipt.id, decision("REJECT"))]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const payment = await fixture.admin.enrollmentPayment.findUniqueOrThrow({ where: { id: bob.receipt.id } });
    expect(await fixture.admin.packageEntitlement.count({ where: { userId: bob.userId } })).toBe(payment.status === "CONFIRMED" ? 1 : 0);
    expect(await fixture.admin.paymentOutcome.count()).toBe(2);
    expect(await fixture.admin.auditLog.count({ where: { action: "ENROLLMENT_PAYMENT_DECIDED" } })).toBe(2);
  });

  it("rolls back all decision effects when the enclosing transaction fails after SQL activation", async () => {
    const seed = await pending(); const input = decision();
    await expect(fixture.asUser(fixture.actor.id, async tx => {
      await decidePayment(tx, seed.receipt.id, input);
      // Real SQL failure after activation, not a mock of the production procedure.
      await tx.$queryRaw`SELECT 1 / 0`;
    })).rejects.toThrow();
    expect((await fixture.admin.enrollmentPayment.findUniqueOrThrow({ where: { id: seed.receipt.id } })).status).toBe("PENDING");
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { id: seed.application.id } })).status).toBe("APPROVED");
    expect(await fixture.admin.studentEnrollment.count()).toBe(0);
    expect(await fixture.admin.packageEntitlement.count()).toBe(0);
    expect(await fixture.admin.paymentOutcome.count()).toBe(0);
    expect(await fixture.admin.paymentOutcomeDelivery.count()).toBe(0);
    expect(await fixture.admin.auditLog.count({ where: { action: "ENROLLMENT_PAYMENT_DECIDED" } })).toBe(0);
    expect((await decide(seed.receipt.id, input)).payment.status).toBe("Confirmed");
  });

  it("fails closed before activation when the Student is no longer active", async () => {
    const seed = await pending();
    await fixture.admin.user.update({ where: { id: seed.userId }, data: { status: "SUSPENDED" } });
    await expect(decide(seed.receipt.id)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect(await fixture.admin.packageEntitlement.count()).toBe(0);
    expect(await fixture.admin.paymentOutcome.count()).toBe(0);
  });

  it("keeps the audit helper private and refuses direct SQL without explicit confirmation", async () => {
    const seed = await pending();
    const rows = await fixture.asUser(fixture.actor.id, tx => tx.$queryRaw<Array<{ outcome: string }>>`
      SELECT * FROM public.oak_payment_decide(${seed.receipt.id}::uuid,${randomUUID()}::uuid,1,'CONFIRM',false,NULL)`);
    expect(rows[0]?.outcome).toBe("INVALID");
    const permissions = await fixture.runtime.$queryRaw<Array<{ helper: boolean; writes: boolean; member: boolean }>>`
      SELECT has_function_privilege(current_user,'public.oak_payment_audit(uuid,text)','EXECUTE') AS helper,
        has_table_privilege(current_user,'public.enrollment_payments','INSERT,UPDATE,DELETE') AS writes,
        pg_has_role(current_user,'oak_enrollment_owner','MEMBER') AS member`;
    expect(permissions).toEqual([{ helper: false, writes: false, member: false }]);
    expect(await fixture.admin.packageEntitlement.count()).toBe(0);
  });
});
