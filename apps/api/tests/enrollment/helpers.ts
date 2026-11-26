import { randomUUID } from "node:crypto";
import type { createSecurityDatabase } from "../helpers/db.js";

/**
 * Insert only this guarded fixture's synthetic offer/approved application/checkout.
 * @param fixture Connected/reset local disposable fixture; privileged client is setup-only.
 * @param userId An explicitly owned Alice/Bob identity.
 * @param experienced Whether to create Experienced Group without uniform instead of Module 1.
 * @param elite Use an Elite no-uniform source on the reviewed disposable schema.
 * @returns Synthetic offer/application/checkout records for restricted-client assertions.
 * @throws On foreign identity or failed SQL invariant. No remote, payment or provider call.
 */
export async function enrollmentFixture(
  fixture: ReturnType<typeof createSecurityDatabase>, userId: string, experienced = false, elite = false,
) {
  if (userId !== fixture.alice.id && userId !== fixture.bob.id) throw new Error("Foreign enrollment fixture refused.");
  if (elite && !experienced) throw new Error("Elite fixture requires Experienced classification.");
  const offerId = randomUUID();
  fixture.ownEnrollmentOffer(offerId);
  const offer = await fixture.admin.trainingOffer.create({ data: {
    id: offerId, code: experienced ? elite ? "EXPERIENCED_ELITE_NO_UNIFORM" : "EXPERIENCED_GROUP_NO_UNIFORM" : "MODULE_1_GROUP",
    studentType: experienced ? "EXPERIENCED" : "NEW_WHITE_BELT",
    amountDueCentavos: experienced ? 399900 : 649900, includesUniform: !experienced, classMinutes: elite ? 60 : 90,
  } });
  const application = await fixture.admin.registrationApplication.create({ data: {
    userId, studentType: offer.studentType, stage: "SUBMITTED", status: "APPROVED",
    startOperationId: randomUUID(), submitOperationId: randomUUID(), submissionHash: "a".repeat(64),
    submittedAt: new Date(), approvedAt: new Date(),
  } });
  const checkout = await fixture.admin.enrollmentCheckout.create({ data: {
    userId, applicationId: application.id, offerId: offer.id, offerVersion: offer.version,
    offerCode: offer.code, studentType: offer.studentType, amountDueCentavos: offer.amountDueCentavos,
    includesUniform: offer.includesUniform, paidSessions: 8, bonusSessions: 2, classMinutes: offer.classMinutes,
    frequency: 2, availability: "weekday", program: experienced ? "mixed" : null,
    destinationSnapshot: { mode: "synthetic",
      gcash: { payeeName: "Synthetic Fixture Payee", assetVersion: "a".repeat(64) },
      qrPh: { payeeName: "Synthetic Fixture Payee", assetVersion: "b".repeat(64) } },
    operationId: randomUUID(), payloadHash: "c".repeat(64),
  } });
  return { offer, application, checkout };
}

/**
 * Seed explicitly owned Ready metadata for payment-only regression fixtures, without a provider call.
 * @param fixture Guarded local fixture. @param checkoutId Its owned checkout. @param id Synthetic image UUID.
 * @returns Receipt ID. @throws On foreign ownership or conflicting evidence; never overwrites existing metadata.
 * @remarks Decoder/upload acceptance is separately covered by receipt-upload DB/HTTP tests.
 */
export async function readyReceiptFixture(fixture: ReturnType<typeof createSecurityDatabase>, checkoutId: string, id = checkoutId): Promise<string> {
  const checkout = await fixture.admin.enrollmentCheckout.findUniqueOrThrow({ where: { id: checkoutId } });
  if (checkout.userId !== fixture.alice.id && checkout.userId !== fixture.bob.id) throw new Error("Foreign receipt fixture refused.");
  const existing = await fixture.admin.paymentReceipt.findUnique({ where: { id } });
  if (existing) {
    if (existing.userId !== checkout.userId || existing.checkoutId !== checkoutId || existing.state !== "READY") throw new Error("Receipt fixture conflict.");
    return id;
  }
  await fixture.admin.paymentReceipt.create({ data: { id, operationId: randomUUID(), userId: checkout.userId, checkoutId,
    amountDueCentavos: checkout.amountDueCentavos, objectKey: `${checkout.userId}/${id}.png`, mimeType: "image/png", byteSize: 5120,
    checksum: "a".repeat(64), width: 400, height: 400, state: "READY", createdAt: new Date(Date.now() - 1000), readyAt: new Date() } });
  return id;
}

/** Payment-only fixture variant; adds synthetic Ready image metadata to the standard owned checkout. */
export async function payableEnrollmentFixture(fixture: ReturnType<typeof createSecurityDatabase>, userId: string, experienced = false) {
  const seed = await enrollmentFixture(fixture, userId, experienced);
  await readyReceiptFixture(fixture, seed.checkout.id); return seed;
}
