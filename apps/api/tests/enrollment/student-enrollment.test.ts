import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { payableEnrollmentFixture as enrollmentFixture, readyReceiptFixture } from "./helpers.js";
import { createCheckout, listOffers, listPayments, submitPayment } from "../../src/modules/enrollment/enrollment.service.js";
import type { PaymentDestinationSnapshot } from "@oak/shared";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";

const fixture = createSecurityDatabase({ concurrency: true });
const destination: PaymentDestinationSnapshot = { mode: "synthetic",
  gcash: { payeeName: "Synthetic Fixture Payee", assetVersion: "a".repeat(64) },
  qrPh: { payeeName: "Synthetic Fixture Payee", assetVersion: "b".repeat(64) } };
const defaults = ["00400000-0000-4000-8000-000000000001", "00400000-0000-4000-8000-000000000002", "00400000-0000-4000-8000-000000000003"];

describe("first Student checkout and Pending payment restricted transactions", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => { await fixture.reset(); for (const id of defaults) fixture.ownEnrollmentOffer(id); });
  afterAll(() => fixture.close());
  const asAlice = async <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => {
    const value = await fixture.asUser(fixture.alice.id, work);
    if (value && typeof value === "object" && "destination" in value && "id" in value && typeof value.id === "string") await readyReceiptFixture(fixture, value.id);
    return value;
  };
  const claim = (checkoutId: string, reference = "SYNTHETIC-CLAIM-1") => ({
    operationId: randomUUID(), checkoutId, receiptId: checkoutId, method: "qr_ph" as const, amountSentCentavos: 649900, reference,
  });

  it("lists only eligible first offers for each registered type", async () => {
    await enrollmentFixture(fixture, fixture.alice.id);
    await enrollmentFixture(fixture, fixture.bob.id, true);
    expect((await asAlice(tx => listOffers(tx))).map(o => o.offerCode)).toEqual(["MODULE_1_GROUP"]);
    const experienced = await fixture.asUser(fixture.bob.id, tx => listOffers(tx));
    expect(experienced.map(o => o.amountDueCentavos).sort()).toEqual([399900, 399900, 550000, 600000]);
    expect(experienced.filter(o=>o.offerCode.startsWith("EXPERIENCED_ELITE")).every(o=>o.classMinutes===60)).toBe(true);
    expect(experienced.every(o => o.studentType === "experienced")).toBe(true);
  });

  it("creates a frozen own checkout, recovers a lost receipt and rejects changed operation input", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const input = { operationId: randomUUID(), offerId: seed.offer.id, offerVersion: seed.offer.version,
      frequency: 2 as const, availability: "weekday" as const };
    const first = await asAlice(tx => createCheckout(tx, input, destination));
    await fixture.admin.trainingOffer.update({ where: { id: seed.offer.id }, data: { amountDueCentavos: 650000, version: 2 } });
    expect(await asAlice(tx => createCheckout(tx, input, destination))).toEqual(first);
    await expect(asAlice(tx => createCheckout(tx, { ...input, frequency: 3 }, destination))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect(first.amountDueCentavos).toBe(649900);
    expect(await fixture.admin.auditLog.count({ where: { action: "ENROLLMENT_CHECKOUT_CREATED" } })).toBe(1);
    expect(verifyAuditChain(await fixture.admin.auditLog.findMany()).valid).toBe(true);
  });

  it("rejects missing approval, Admin identities, type/program mismatches and stale offers", async () => {
    await expect(asAlice(tx => listOffers(tx))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    await expect(fixture.asUser(fixture.actor.id, tx => listOffers(tx))).rejects.toMatchObject({ code: "FORBIDDEN" });
    const input = { operationId: randomUUID(), offerId: seed.offer.id, offerVersion: 1,
      frequency: 2 as const, availability: "weekday" as const };
    await expect(asAlice(tx => createCheckout(tx, { ...input, program: "mixed" }, destination))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await expect(asAlice(tx => createCheckout(tx, { ...input, offerVersion: 2 }, destination))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await fixture.admin.registrationApplication.update({ where: { id: seed.application.id }, data: { status: "FREE_TRIAL_SCHEDULED", approvedAt: null } });
    await expect(asAlice(tx => createCheckout(tx, input, destination))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
  });

  it("requires own checkout and exact frozen full amount without creating any entitlement", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    await enrollmentFixture(fixture, fixture.bob.id, true);
    await expect(fixture.asUser(fixture.bob.id, tx => submitPayment(tx, claim(seed.checkout.id), destination))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    for (const amountSentCentavos of [649899, 649901]) {
      await expect(asAlice(tx => submitPayment(tx, { ...claim(seed.checkout.id), amountSentCentavos }, destination))).rejects.toMatchObject({ code: "PAYMENT_AMOUNT_MISMATCH" });
    }
    const receipt = await asAlice(tx => submitPayment(tx, claim(seed.checkout.id), destination));
    expect(receipt.status).toBe("Pending");
    expect(await fixture.admin.studentEnrollment.count()).toBe(0);
    expect(await fixture.admin.packageEntitlement.count()).toBe(0);
    expect((await fixture.admin.registrationApplication.findUniqueOrThrow({ where: { id: seed.application.id } })).status).toBe("APPROVED");
  });

  it("requires an Experienced program and rejects forged checkout authority", async () => {
    const seed = await enrollmentFixture(fixture, fixture.bob.id, true);
    const input = { operationId: randomUUID(), offerId: seed.offer.id, offerVersion: 1,
      frequency: 3 as const, availability: "weekend" as const };
    await expect(fixture.asUser(fixture.bob.id, tx => createCheckout(tx, input, destination))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    const forged = { ...input, program: "poomsae" as const, amountDueCentavos: 1 };
    await expect(fixture.asUser(fixture.bob.id, tx => createCheckout(tx, forged, destination))).rejects.toThrow();
    const own = await fixture.asUser(fixture.bob.id, tx => createCheckout(tx, { ...input, program: "poomsae" }, destination));
    expect(own).toMatchObject({ amountDueCentavos: 399900, frequency: 3, availability: "weekend", program: "poomsae" });
  });

  it("replays the same payment operation once, rejects changed payload and freezes price", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const input = claim(seed.checkout.id, "  Ref-1 Ab  ");
    const receipt = await asAlice(tx => submitPayment(tx, input, destination));
    await fixture.admin.trainingOffer.update({ where: { id: seed.offer.id }, data: { amountDueCentavos: 650000, version: 2 } });
    expect(await asAlice(tx => submitPayment(tx, input, destination))).toEqual(receipt);
    await expect(asAlice(tx => submitPayment(tx, { ...input, method: "gcash" }, destination))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect(receipt.reference).toBe("Ref-1 Ab");
    expect(await fixture.admin.enrollmentPayment.count()).toBe(1);
    expect(await fixture.admin.auditLog.count({ where: { action: "ENROLLMENT_PAYMENT_SUBMITTED" } })).toBe(1);
  });

  it("serializes same-operation and different-operation duplicate submissions", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const input = claim(seed.checkout.id);
    const same = await Promise.all([asAlice(tx => submitPayment(tx, input, destination)), asAlice(tx => submitPayment(tx, input, destination))]);
    expect(same[0]).toEqual(same[1]);
    await expect(asAlice(tx => submitPayment(tx, claim(seed.checkout.id, "OTHER-REFERENCE"), destination))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect(await fixture.admin.enrollmentPayment.count()).toBe(1);
  });

  it("allows only one winner for concurrent different claims by the same Student", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const results = await Promise.allSettled([
      asAlice(tx => submitPayment(tx, claim(seed.checkout.id, "CONCURRENT-A"), destination)),
      asAlice(tx => submitPayment(tx, claim(seed.checkout.id, "CONCURRENT-B"), destination)),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(await fixture.admin.enrollmentPayment.count()).toBe(1);
    expect(await fixture.admin.auditLog.count({ where: { action: "ENROLLMENT_PAYMENT_SUBMITTED" } })).toBe(1);
  });

  it("refuses operation UUID reuse by a foreign account without revealing its receipt", async () => {
    const alice = await enrollmentFixture(fixture, fixture.alice.id);
    const bob = await enrollmentFixture(fixture, fixture.bob.id, true);
    const operationId = randomUUID();
    await asAlice(tx => submitPayment(tx, { ...claim(alice.checkout.id), operationId }, destination));
    await expect(fixture.asUser(fixture.bob.id, tx => submitPayment(tx,
      { ...claim(bob.checkout.id, "OTHER-ACCOUNT"), operationId, amountSentCentavos: 399900 }, destination)))
      .rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect(await fixture.admin.enrollmentPayment.count()).toBe(1);
  });

  it("blocks changed destination submissions while recovering an existing receipt", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const input = claim(seed.checkout.id);
    const changed = { ...destination, gcash: { ...destination.gcash, assetVersion: "f".repeat(64) } };
    await expect(asAlice(tx => submitPayment(tx, input, changed))).rejects.toMatchObject({ code: "PAYMENT_DESTINATION_UNAVAILABLE" });
    const receipt = await asAlice(tx => submitPayment(tx, input, destination));
    expect(await asAlice(tx => submitPayment(tx, input, changed))).toEqual(receipt);
  });

  it("keeps original receipts recoverable after enrollment but refuses new first-enrollment operations", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const checkoutInput = { operationId: randomUUID(), offerId: seed.offer.id, offerVersion: 1,
      frequency: 2 as const, availability: "weekday" as const };
    const checkout = await asAlice(tx => createCheckout(tx, checkoutInput, destination));
    const input = claim(checkout.id);
    const receipt = await asAlice(tx => submitPayment(tx, input, destination));
    // Privileged synthetic fixture setup, not production activation behavior.
    await fixture.admin.enrollmentPayment.update({ where: { id: receipt.id }, data: {
      status: "CONFIRMED", version: 2, decisionOperationId: randomUUID(), decisionHash: "e".repeat(64),
      decidedBy: fixture.actor.id, decidedAt: new Date(),
    } });
    await fixture.admin.studentEnrollment.create({ data: {
      userId: fixture.alice.id, applicationId: seed.application.id, paymentId: receipt.id,
    } });
    await fixture.admin.registrationApplication.update({ where: { id: seed.application.id }, data: { status: "ENROLLED" } });
    expect((await asAlice(tx => submitPayment(tx, input, destination))).status).toBe("Confirmed");
    expect(await asAlice(tx => createCheckout(tx, checkoutInput, destination))).toEqual(checkout);
    await expect(asAlice(tx => submitPayment(tx, claim(checkout.id, "NEW-AFTER-ENROLLMENT"), destination))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await expect(asAlice(tx => listOffers(tx))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
  });

  it("exposes only reviewed entry points and rejects unscoped SQL without creating offers", async () => {
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.oak_enrollment_offers()`).rejects.toThrow();
    expect(await fixture.admin.trainingOffer.count()).toBe(0);
    const permissions = await fixture.runtime.$queryRaw<Array<{ helpers: boolean; writes: boolean }>>`
      SELECT has_function_privilege(current_user,'public.oak_enrollment_student(boolean)','EXECUTE') OR
        has_function_privilege(current_user,'public.oak_enrollment_audit(text,uuid,text)','EXECUTE') AS helpers,
        has_table_privilege(current_user,'public.enrollment_payments','INSERT,UPDATE,DELETE') AS writes`;
    expect(permissions).toEqual([{ helpers: false, writes: false }]);
  });

  it("allows only one winner of cross-method, cross-student normalized-reference races", async () => {
    const alice = await enrollmentFixture(fixture, fixture.alice.id);
    const bob = await enrollmentFixture(fixture, fixture.bob.id, true);
    const results = await Promise.allSettled([
      asAlice(tx => submitPayment(tx, claim(alice.checkout.id, " Race Ref-1 "), destination)),
      fixture.asUser(fixture.bob.id, tx => submitPayment(tx, { ...claim(bob.checkout.id, "race ref-1"), amountSentCentavos: 399900, method: "qr_ph" }, destination)),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const loser = results.find(result => result.status === "rejected");
    expect(loser?.status === "rejected" && loser.reason).toMatchObject({ code: "PAYMENT_REFERENCE_UNAVAILABLE" });
    expect(await fixture.admin.enrollmentPayment.count()).toBe(1);
  });

  it("reserves rejected references and returns only owned bounded history", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const old = await asAlice(tx => submitPayment(tx, claim(seed.checkout.id), destination));
    await fixture.admin.enrollmentPayment.update({ where: { id: old.id }, data: {
      status: "REJECTED", version: 2, decisionOperationId: randomUUID(), decisionHash: "e".repeat(64),
      decidedBy: fixture.actor.id, decidedAt: new Date(), reason: "Synthetic rejection",
    } });
    // A replacement claim needs fresh image evidence; rejected payments retain theirs.
    const receiptId = await readyReceiptFixture(fixture, seed.checkout.id, randomUUID());
    await expect(asAlice(tx => submitPayment(tx, { ...claim(seed.checkout.id, "synthetic-claim-1"), receiptId }, destination))).rejects.toMatchObject({ code: "PAYMENT_REFERENCE_UNAVAILABLE" });
    expect(await fixture.admin.paymentReceipt.findUnique({ where: { id: receiptId } })).toMatchObject({ paymentId: null });
    const next = await asAlice(tx => submitPayment(tx, { ...claim(seed.checkout.id, "SYNTHETIC-CLAIM-2"), receiptId }, destination));
    const page = await asAlice(tx => listPayments(tx, { limit: 1 }));
    expect(page.items.map(row => row.id)).toEqual([next.id]);
    expect(page.nextCursor).toBe(next.id);
    expect((await asAlice(tx => listPayments(tx, { limit: 1, cursor: next.id }))).items.map(row => row.id)).toEqual([old.id]);
    expect((await fixture.asUser(fixture.bob.id, tx => listPayments(tx, { limit: 20 }))).items).toEqual([]);
    await expect(fixture.asUser(fixture.bob.id, tx => listPayments(tx, { limit: 20, cursor: next.id }))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
  });

  it("rolls back submission and its audit if the enclosing transaction fails", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    await expect(asAlice(async tx => { await submitPayment(tx, claim(seed.checkout.id), destination); throw new Error("Synthetic rollback"); })).rejects.toThrow("Synthetic rollback");
    expect(await fixture.admin.enrollmentPayment.count()).toBe(0);
    expect(await fixture.admin.auditLog.count({ where: { action: "ENROLLMENT_PAYMENT_SUBMITTED" } })).toBe(0);
  });
});
