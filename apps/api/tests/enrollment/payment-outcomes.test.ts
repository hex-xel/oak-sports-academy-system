import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { payableEnrollmentFixture as enrollmentFixture } from "./helpers.js";
import { submitPayment } from "../../src/modules/enrollment/enrollment.service.js";
import { decidePayment, getAdminPayment } from "../../src/modules/payments/payment.service.js";
import { listPaymentOutcomes, sendPaymentOutcome, type PaymentNotificationDatabase } from "../../src/modules/notifications/payment-outcomes.service.js";
import type { AssessmentEmailSender } from "../../src/lib/email.js";

const fixture = createSecurityDatabase({ concurrency: true });
const run: PaymentNotificationDatabase = work => fixture.asUser(fixture.actor.id, work);
const destination = { mode: "synthetic" as const,
  gcash: { payeeName: "Synthetic Fixture Payee", assetVersion: "a".repeat(64) },
  qrPh: { payeeName: "Synthetic Fixture Payee", assetVersion: "b".repeat(64) } };

async function terminal(bob = false, reject = false) {
  const userId = bob ? fixture.bob.id : fixture.alice.id;
  const seed = await enrollmentFixture(fixture, userId, bob);
  const payment = await fixture.asUser(userId, tx => submitPayment(tx, { operationId: randomUUID(),
    checkoutId: seed.checkout.id, receiptId: seed.checkout.id, method: "qr_ph", amountSentCentavos: seed.offer.amountDueCentavos,
    reference: `SYNTHETIC-${randomUUID()}` }, destination));
  const detail = await run(tx => decidePayment(tx, payment.id, { operationId: randomUUID(), expectedVersion: 1,
    decision: reject ? "REJECT" : "CONFIRM", confirmed: true }));
  return { detail, seed, userId, id: payment.id };
}

describe("durable own payment outcomes and bounded post-commit delivery", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterAll(() => fixture.close());

  it("resolves Admin identity independently of the returned id output column (SQLSTATE42702 regression)", async () => {
    const missing = randomUUID();
    expect(await run(tx => tx.$queryRaw`SELECT * FROM public.oak_payment_delivery_status(${missing}::uuid)`)).toEqual([]);
    const row = await terminal();
    const claims = await run(tx => tx.$queryRaw<Array<{ id: string; leaseId: string }>>`
      SELECT * FROM public.oak_payment_delivery_claim(${row.id}::uuid,NULL,false)`);
    expect(claims).toHaveLength(1);
    expect(claims[0]?.id).toBe(row.detail.delivery?.id);
    expect(claims[0]?.leaseId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("commits one intent with each durable outcome", async () => {
    const row = await terminal();
    expect(row.detail.delivery).toMatchObject({ state: "Pending", attemptCount: 0 });
    expect(await fixture.admin.paymentOutcomeDelivery.count()).toBe(1);
    const own = await fixture.asUser(row.userId, tx => listPaymentOutcomes(tx, {}));
    expect(own).toMatchObject({ studentId: row.userId, items: [{ paymentId: row.id, status: "Confirmed" }], nextCursor: null });
    expect(JSON.stringify(own)).not.toMatch(/email|provider|lease|idempotency|reference|reasonCode/);
  });

  it("keeps foreign outcomes/cursors hidden, denies Admin-as-Student and denies Student delivery claims", async () => {
    const alice = await terminal(); const bob = await terminal(true, true);
    const own = await fixture.asUser(fixture.bob.id, tx => listPaymentOutcomes(tx, {}));
    expect(own.items.map(item => item.paymentId)).toEqual([bob.id]);
    const foreign = (await fixture.admin.paymentOutcome.findFirstOrThrow({ where: { paymentId: alice.id } })).id;
    await expect(fixture.asUser(fixture.bob.id, tx => listPaymentOutcomes(tx, { cursor: foreign }))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await expect(run(tx => listPaymentOutcomes(tx, {}))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`SELECT * FROM public.oak_payment_delivery_claim(${alice.id}::uuid,NULL,true)`)).rejects.toThrow();
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.oak_payment_delivery_status(${alice.id}::uuid)`).rejects.toThrow();
  });

  it("retains activation/outcome after provider failure; explicit retry uses identical key/content and Sent never resends", async () => {
    const row = await terminal();
    const sender = vi.fn<AssessmentEmailSender>().mockRejectedValueOnce(new Error("Synthetic provider unavailable"))
      .mockResolvedValue({ providerId: randomUUID() });
    expect(await sendPaymentOutcome(run, row.id, sender)).toMatchObject({ state: "Failed", attemptCount: 1 });
    expect(await fixture.admin.packageEntitlement.count()).toBe(1);
    expect(await fixture.admin.paymentOutcome.count()).toBe(1);
    expect(await sendPaymentOutcome(run, row.id, sender)).toMatchObject({ state: "Failed", attemptCount: 1 });
    expect(sender).toHaveBeenCalledTimes(1); // Replayed decisions do not retry a failed email.
    const sent = await sendPaymentOutcome(run, row.id, sender, row.detail.delivery!.id);
    expect(sent).toMatchObject({ state: "Sent", attemptCount: 2 }); expect(sent.acceptedAt).not.toBeNull();
    expect(sender.mock.calls[0]?.[0]).toEqual(sender.mock.calls[1]?.[0]);
    expect(sender.mock.calls[1]?.[0].text).toContain("Asia/Manila");
    expect(await sendPaymentOutcome(run, row.id, sender, row.detail.delivery!.id)).toEqual(sent);
    expect(sender).toHaveBeenCalledTimes(2);
    expect(await fixture.admin.auditLog.count({ where: { action: "PAYMENT_NOTIFICATION_RETRIED" } })).toBe(1);
  });

  it("leases concurrent dispatch so only one provider request runs", async () => {
    const row = await terminal();
    let entered!: () => void; let release!: () => void;
    const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
    const releasePromise = new Promise<void>(resolve => { release = resolve; });
    const sender = vi.fn<AssessmentEmailSender>().mockImplementation(async () => { entered(); await releasePromise; return { providerId: randomUUID() }; });
    const first = sendPaymentOutcome(run, row.id, sender);
    await enteredPromise;
    try {
      expect(await sendPaymentOutcome(run, row.id, sender, row.detail.delivery!.id)).toMatchObject({ state: "Pending", attemptCount: 1 });
      expect(sender).toHaveBeenCalledTimes(1);
    } finally { release(); }
    expect(await first).toMatchObject({ state: "Sent", attemptCount: 1 });
  });

  it("bounds explicit attempts and provider-key retry window without touching the payment", async () => {
    const alice = await terminal(); const bob = await terminal(true, true);
    const sender = vi.fn<AssessmentEmailSender>().mockRejectedValue(new Error("Synthetic failure"));
    for (let attempt = 0; attempt < 4; attempt++) await sendPaymentOutcome(run, alice.id, sender, alice.detail.delivery!.id);
    expect(sender).toHaveBeenCalledTimes(3);
    expect((await run(tx => getAdminPayment(tx, alice.id))).delivery).toMatchObject({ state: "Failed", attemptCount: 3, reasonCode: "RETRY_LIMIT" });
    await fixture.admin.paymentOutcomeDelivery.update({ where: { id: bob.detail.delivery!.id }, data: {
      state: "FAILED", firstAttemptAt: new Date(Date.now() - 24 * 60 * 60 * 1000), attemptCount: 1,
    } });
    expect(await sendPaymentOutcome(run, bob.id, sender, bob.detail.delivery!.id)).toMatchObject({ state: "Failed", reasonCode: "RETRY_WINDOW_EXPIRED" });
    expect(sender).toHaveBeenCalledTimes(3);
    expect(await fixture.admin.packageEntitlement.count()).toBe(1);
    await expect(sendPaymentOutcome(run, alice.id, sender, bob.detail.delivery!.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("recovers a crashed expired lease and ignores the old worker receipt", async () => {
    const row = await terminal();
    const claims = await run(tx => tx.$queryRaw<Array<{ id: string; leaseId: string; idempotencyKey: string }>>`
      SELECT * FROM public.oak_payment_delivery_claim(${row.id}::uuid,NULL,false)`);
    const old = claims[0]!;
    await fixture.admin.paymentOutcomeDelivery.update({ where: { id: old.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } });
    const sender = vi.fn<AssessmentEmailSender>().mockResolvedValue({ providerId: randomUUID() });
    expect(await sendPaymentOutcome(run, row.id, sender, old.id)).toMatchObject({ state: "Sent", attemptCount: 2 });
    expect(sender.mock.calls[0]?.[0].idempotencyKey).toBe(old.idempotencyKey);
    const stale = await run(tx => tx.$queryRaw<Array<{ saved: boolean }>>`
      SELECT public.oak_payment_delivery_result(${row.id}::uuid,${old.id}::uuid,${old.leaseId}::uuid,NULL) AS saved`);
    expect(stale).toEqual([{ saved: false }]);
    expect((await run(tx => getAdminPayment(tx, row.id))).delivery?.state).toBe("Sent");
  });
});
