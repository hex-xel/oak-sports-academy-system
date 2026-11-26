import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ModuleProgressReceipt, PaymentDestinationSnapshot, RenewalCheckout, RenewalPayment, SubmitRenewalPaymentRequest } from "@oak/shared";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createRenewalCheckout, getRenewalEligibility, recoverRenewalPayment, submitRenewalPayment } from "../../src/modules/enrollment/renewal.service.js";
import { readPaymentDestination } from "../../src/modules/enrollment/enrollment.destinations.js";
import { submitPayment } from "../../src/modules/enrollment/enrollment.service.js";
import { changeModuleProgress } from "../../src/modules/enrollment/module-progress.service.js";
import { createRenewalReceiptService } from "../../src/modules/enrollment/renewal-receipts.service.js";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";
import { checkClosedRenewalDeployment } from "../../scripts/helpers/renewal-security.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { enrollmentFixture, readyReceiptFixture } from "./helpers.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";

const fixture = createSecurityDatabase({ concurrency: true }), helpers = renewalFoundationFixture(fixture);
let server: AppRuntime;
const destination = () => readPaymentDestination();
const token = async (id: string) => (await createSession(id, {}, fixture.runtime)).sessionToken;
const path = (id: string) => `/api/v1/student/renewals/${id}/payment`;
const recovery = (id: string) => `/api/v1/student/renewals/payment-operations/${id}`;
function ownPayment(receipt: RenewalPayment) { fixture.ownRenewalRecord("enrollment_payments", receipt.id); return receipt; }
function ownProgress(receipt: ModuleProgressReceipt) {
  fixture.ownRenewalRecord("module_progress", receipt.progressId); fixture.ownRenewalRecord("module_progress_operations", receipt.operationId); fixture.ownRenewalRecord("module_progress_revisions", receipt.revisionId); return receipt;
}
async function quote(userId: string = fixture.alice.id): Promise<RenewalCheckout> {
  for (const suffix of ["1", "2", "3"]) fixture.ownEnrollmentOffer(`00700000-0000-4000-8000-00000000000${suffix}`);
  const q = await fixture.asUser(userId, async tx => {
    const state = await getRenewalEligibility(tx);
    return createRenewalCheckout(tx, { operationId: randomUUID(), offerId: state.offers[0]!.id, offerVersion: state.offers[0]!.version,
      expectedCurrentPackageVersion: state.currentPackageVersion!, expectedProgressVersion: state.progressVersion, frequency: 2, availability: "weekday",
      ...(state.currentPackage?.module === null ? { program: "mixed" as const } : {}) }, destination());
  });
  fixture.ownRenewalRecord("enrollment_checkouts", q.id); fixture.ownRenewalRecord("renewal_checkout_context", q.id); return q;
}
async function input(q: RenewalCheckout): Promise<SubmitRenewalPaymentRequest> {
  return { operationId: randomUUID(), checkoutId: q.id, method: "qr_ph", amountSentCentavos: q.offer.amountDueCentavos,
    reference: `Synthetic-${randomUUID()}`, receiptId: await readyReceiptFixture(fixture, q.id, randomUUID()) };
}
const submit = (value: unknown, current: PaymentDestinationSnapshot | null = destination(), userId: string = fixture.alice.id) =>
  fixture.asUser(userId, async tx => ownPayment(await submitRenewalPayment(tx, value, current)));
const recover = (operation: string, userId: string = fixture.alice.id) => fixture.asUser(userId, tx => recoverRenewalPayment(tx, operation));
async function setup() {
  const source = await helpers.source(false, new Date(Date.now() - 60 * 86400000)); const q = await quote();
  return { source, q, value: await input(q), bearer: await token(fixture.alice.id) };
}
async function rejectPrivileged(id: string) {
  // Structural later-decision setup only; T015 intentionally exposes no renewal decision route.
  await fixture.admin.enrollmentPayment.update({ where: { id }, data: { status: "REJECTED", version: 2, decisionOperationId: randomUUID(),
    decisionHash: "d".repeat(64), decidedBy: fixture.actor.id, decidedAt: new Date(), reason: "Synthetic rejection." } });
}

describe("mounted renewal Pending submission and original own payment recovery", () => {
  beforeAll(() => fixture.connect()); beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server.close()); afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("enforces role/ownership, strict route/body intent and original-operation privacy", async () => {
    const s = await setup(), admin = await token(fixture.actor.id), bob = await token(fixture.bob.id);
    expect((await request(server.app).post(path(s.q.id)).send(s.value)).status).toBe(401);
    expect((await request(server.app).post(path(s.q.id)).set("Authorization", `Bearer ${admin}`).send(s.value)).status).toBe(403);
    expect((await request(server.app).post(path(s.q.id)).set("Authorization", `Bearer ${bob}`).send(s.value)).status).toBe(409);
    for (const patch of [{ userId: fixture.bob.id }, { module: 2 }, { redeemedSessions: 100 }, { receiptUrl: "https://invalid.example/receipt.png" }, { receiptId: undefined }]) {
      expect((await request(server.app).post(path(s.q.id)).set("Authorization", `Bearer ${s.bearer}`).send({ ...s.value, ...patch })).status).toBe(400);
    }
    expect((await request(server.app).post(path(randomUUID())).set("Authorization", `Bearer ${s.bearer}`).send(s.value)).status).toBe(400);
    expect((await request(server.app).post(`${path(s.q.id)}?studentId=${fixture.alice.id}`).set("Authorization", `Bearer ${s.bearer}`).send(s.value)).status).toBe(400);
    expect((await request(server.app).get(recovery(s.value.operationId)).set("Authorization", `Bearer ${bob}`)).body).toEqual({ found: false });
    expect((await request(server.app).get(`${recovery(s.value.operationId)}?activity=interactive`).set("Authorization", `Bearer ${s.bearer}`)).status).toBe(400);
    expect(await fixture.admin.enrollmentPayment.count({ where: { purpose: "RENEWAL" } })).toBe(0);
  });

  it("commits exactly one Pending claim/attachment/audit, normalizes reference and recovers only its original acknowledgement", async () => {
    const s = await setup(); s.value = { ...s.value, operationId: s.q.operationId };
    const before = await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: s.source.grantId } });
    const saved = await request(server.app).post(path(s.q.id)).set("Authorization", `Bearer ${s.bearer}`).send({ ...s.value, reference: `  ${s.value.reference}  ` });
    expect(saved.status).toBe(200); ownPayment(saved.body.payment); expect(saved.headers["cache-control"]).toBe("no-store");
    expect(saved.body).toMatchObject({ studentId: fixture.alice.id, payment: { purpose: "RENEWAL", status: "Pending", version: 1, receiptId: s.value.receiptId, reference: s.value.reference } });
    expect(await submit({ ...s.value, reference: s.value.reference.toLowerCase() }, null)).toEqual(saved.body.payment);
    const found = await request(server.app).get(recovery(s.value.operationId)).set("Authorization", `Bearer ${s.bearer}`);
    expect(found.status).toBe(200); expect(found.headers["cache-control"]).toBe("no-store"); expect(found.body).toEqual({ found: true, result: { kind: "Payment", receipt: saved.body.payment } });
    const originalQuote = await request(server.app).get(`/api/v1/student/renewals/operations/${s.value.operationId}`).set("Authorization", `Bearer ${s.bearer}`);
    expect(originalQuote.body).toEqual({ found: true, result: { kind: "Checkout", receipt: s.q } });
    expect(await recover(s.value.operationId, fixture.bob.id)).toBeNull(); expect(await recover(randomUUID())).toBeNull();
    const stored = await fixture.admin.enrollmentPayment.findUniqueOrThrow({ where: { id: saved.body.payment.id } });
    expect(stored.canonicalReference).toBe(s.value.reference.toUpperCase());
    expect(await fixture.admin.paymentReceipt.findUnique({ where: { id: s.value.receiptId } })).toMatchObject({ state: "READY", paymentId: stored.id });
    expect(await fixture.admin.auditLog.count({ where: { action: "RENEWAL_PAYMENT_SUBMITTED" } })).toBe(1);
    expect(verifyAuditChain(await fixture.admin.auditLog.findMany()).valid).toBe(true);
    expect(await fixture.admin.packageEntitlement.findUnique({ where: { id: before.id } })).toEqual(before);
    expect(await fixture.admin.enrollmentCurrentPackage.findUnique({ where: { enrollmentId: s.source.enrollmentId } })).toMatchObject({ entitlementId: before.id, version: 1 });
    expect(await fixture.admin.renewalActivation.count()).toBe(0); expect(await fixture.admin.medicalCreditRedemption.count()).toBe(0);
    expect(await fixture.admin.registrationApplication.findFirst({ where: { userId: fixture.alice.id } })).toMatchObject({ status: "APPROVED" });
    await checkClosedRenewalDeployment(fixture.admin);
    const admin = `Bearer ${await token(fixture.actor.id)}`;
    const url = `/api/v1/admin/renewal-payments/${stored.id}/decision`;
    const queue = await request(server.app).get("/api/v1/admin/payments?status=Pending").set("Authorization", admin);
    expect(queue.status).toBe(200);
    expect(queue.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "RENEWAL", payment: expect.objectContaining({ id: stored.id }) })]));
    const all = await request(server.app).get("/api/v1/admin/payments?limit=20&activity=interactive").set("Authorization", admin);
    expect(all.status).toBe(200);
    expect(all.body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "FIRST", payment: expect.objectContaining({ status: "Confirmed" }) }),
      expect.objectContaining({ kind: "RENEWAL", payment: expect.objectContaining({ id: stored.id, status: "Pending" }) }),
    ]));
    for (const row of all.body.items) expect(Object.keys(row).sort()).toEqual(["kind", "payment", "student"]);
    // All Statuses must use one cursor across the renewal and first-payment rows.
    expect(all.body.items).toHaveLength(2);
    const firstPage = await request(server.app).get("/api/v1/admin/payments?limit=1").set("Authorization", admin);
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.items).toEqual(all.body.items.slice(0, 1));
    expect(firstPage.body.nextCursor).toBe(all.body.items[0].payment.id);
    const nextPage = await request(server.app).get(`/api/v1/admin/payments?limit=1&cursor=${firstPage.body.nextCursor}`).set("Authorization", admin);
    expect(nextPage.status).toBe(200);
    expect(nextPage.body.items).toEqual(all.body.items.slice(1));
    expect(nextPage.body.nextCursor).toBeNull();
    const detail = await request(server.app).get(`/api/v1/admin/payments/${stored.id}`).set("Authorization", admin);
    expect(detail.status).toBe(200);
    expect(detail.body.renewal).toMatchObject({ canConfirm: true, projectedTotalSessions: 10 });
    expect((await request(server.app).post(url).set("Authorization", admin).send({})).status).toBe(400);
    const decision = { operationId: randomUUID(), expectedVersion: 1, decision: "REJECT", confirmed: true, reason: "Synthetic reconciliation." };
    expect((await request(server.app).post(url).set("Authorization", `Bearer ${s.bearer}`).send(decision)).status).toBe(403);
    const rejected = await request(server.app).post(url).set("Authorization", admin).send(decision);
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({ operationId: decision.operationId, activation: null, payment: { status: "Rejected" } });
    const recovered = await request(server.app).get(`/api/v1/admin/renewals/operations/${decision.operationId}`).set("Authorization", admin);
    expect(recovered.status).toBe(200);
    expect(recovered.headers["cache-control"]).toBe("no-store");
    expect(recovered.body).toEqual(rejected.body);
  });

  it("rejects amount/destination changes and missing, first, foreign, wrong-quote or retired evidence without partial effects", async () => {
    const s = await setup(), second = await quote(), other = await input(second);
    const firstReceipt = await readyReceiptFixture(fixture, s.source.checkoutId);
    const foreign = await enrollmentFixture(fixture, fixture.bob.id, true), foreignReceipt = await readyReceiptFixture(fixture, foreign.checkout.id);
    await expect(submit({ ...s.value, amountSentCentavos: 1 })).rejects.toMatchObject({ code: "PAYMENT_AMOUNT_MISMATCH" });
    await expect(submit(s.value, null)).rejects.toMatchObject({ code: "PAYMENT_DESTINATION_UNAVAILABLE" });
    await expect(submit(s.value, { ...destination(), gcash: { ...destination().gcash, assetVersion: "0".repeat(64) } })).rejects.toMatchObject({ code: "PAYMENT_DESTINATION_UNAVAILABLE" });
    for (const receiptId of [randomUUID(), firstReceipt, foreignReceipt, other.receiptId]) await expect(submit({ ...s.value, receiptId })).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    await fixture.admin.paymentReceipt.update({ where: { id: s.value.receiptId }, data: { state: "FAILED", readyAt: null, cleanupPending: true, cleanupNotBefore: new Date(Date.now() + 120000) } });
    await expect(submit(s.value)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect(await fixture.admin.enrollmentPayment.count({ where: { purpose: "RENEWAL" } })).toBe(0); expect(await fixture.admin.auditLog.count({ where: { action: "RENEWAL_PAYMENT_SUBMITTED" } })).toBe(0);
  });

  it("requires a new progression quote before submission but honors frozen fees and blocks dependent completion reversal once Pending", async () => {
    const s = await setup(); ownProgress(await fixture.asUser(fixture.actor.id, tx => changeModuleProgress(tx, fixture.alice.id, "1",
      { operationId: randomUUID(), expectedVersion: 1, confirmed: true, assessmentNote: "Synthetic assessment." }, "COMPLETE")));
    await expect(submit(s.value)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    const q = await quote(), next = await input(q); expect(q.module).toBe(2);
    await fixture.admin.trainingOffer.update({ where: { id: q.offer.id }, data: { amountDueCentavos: 499900, version: { increment: 1 } } });
    expect(await submit(next)).toMatchObject({ amountSentCentavos: 399900, status: "Pending" });
    await expect(fixture.asUser(fixture.actor.id, tx => changeModuleProgress(tx, fixture.alice.id, "1",
      { operationId: randomUUID(), expectedVersion: 2, confirmed: true, reason: "Synthetic attempted reversal." }, "REVERSE"))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
  });

  it("honors valid submitted Module1 intent after later completion and keeps original acknowledgement after rejection", async () => {
    const s = await setup(), saved = await submit(s.value);
    ownProgress(await fixture.asUser(fixture.actor.id, tx => changeModuleProgress(tx, fixture.alice.id, "1",
      { operationId: randomUUID(), expectedVersion: 1, confirmed: true, assessmentNote: "Synthetic later completion." }, "COMPLETE")));
    expect(await submit(s.value, null)).toEqual(saved); expect(await recover(s.value.operationId)).toEqual(saved);
    await rejectPrivileged(saved.id);
    expect(await recover(s.value.operationId)).toEqual(saved); expect(await submit(s.value, null)).toEqual(saved);
    expect(await fixture.admin.enrollmentPayment.findUnique({ where: { id: saved.id } })).toMatchObject({ status: "REJECTED", version: 2 });
    expect(await fixture.admin.auditLog.count({ where: { action: "RENEWAL_PAYMENT_SUBMITTED" } })).toBe(1);
  });

  it("retains references across methods/rejected claims and requires fresh receipt/reference for a distinct claim", async () => {
    const s = await setup(), nextQuote = await quote(), next = await input(nextQuote);
    await expect(submit({ ...s.value, reference: ` ${s.source.reference.toLowerCase()} `, method: "qr_ph" })).rejects.toMatchObject({ code: "PAYMENT_REFERENCE_UNAVAILABLE" });
    const saved = await submit(s.value); await rejectPrivileged(saved.id);
    await expect(submit({ ...next, reference: ` ${s.value.reference.toLowerCase()} `, method: "qr_ph" })).rejects.toMatchObject({ code: "PAYMENT_REFERENCE_UNAVAILABLE" });
    await expect(submit({ ...s.value, operationId: randomUUID(), reference: next.reference })).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect(await submit(next)).toMatchObject({ checkoutId: nextQuote.id, receiptId: next.receiptId, status: "Pending" });
    await expect(submit({ ...next, receiptId: s.value.receiptId })).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
  });

  it("rolls claim, attachment and audit back with the caller, then permits the original retry", async () => {
    const s = await setup(), marker = new Error("Synthetic Pending rollback");
    await expect(fixture.asUser(fixture.alice.id, async tx => { ownPayment(await submitRenewalPayment(tx, s.value, destination())); throw marker; })).rejects.toBe(marker);
    expect(await recover(s.value.operationId)).toBeNull(); expect(await fixture.admin.paymentReceipt.findUnique({ where: { id: s.value.receiptId } })).toMatchObject({ paymentId: null });
    expect(await fixture.admin.auditLog.count({ where: { action: "RENEWAL_PAYMENT_SUBMITTED" } })).toBe(0); expect((await submit(s.value)).status).toBe("Pending");
  });

  it("serializes identical concurrent replay and rejects changed payload for the committed operation", async () => {
    const s = await setup(), [a, b] = await Promise.all([submit(s.value), submit(s.value)]); expect(a).toEqual(b);
    for (const patch of [{ reference: "Changed" }, { method: "qr_ph" }, { amountSentCentavos: 1 }, { receiptId: randomUUID() }, { checkoutId: randomUUID() }]) {
      await expect(submit({ ...s.value, ...patch })).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    }
    expect(await fixture.admin.enrollmentPayment.count({ where: { purpose: "RENEWAL" } })).toBe(1); expect(await fixture.admin.auditLog.count({ where: { action: "RENEWAL_PAYMENT_SUBMITTED" } })).toBe(1);
  });

  it("allows only one of two distinct concurrent own claims and does not attach the losing receipt", async () => {
    const s = await setup(), next = await input(s.q); const settled = await Promise.allSettled([submit(s.value), submit(next)]);
    expect(settled.filter(r => r.status === "fulfilled")).toHaveLength(1); expect(settled.filter(r => r.status === "rejected")).toHaveLength(1);
    expect(await fixture.admin.enrollmentPayment.count({ where: { status: "PENDING", userId: fixture.alice.id } })).toBe(1);
    expect(await fixture.admin.paymentReceipt.count({ where: { checkoutId: s.q.id, paymentId: { not: null } } })).toBe(1);
  });

  it("arbitrates a real first-versus-renewal reference race through the shared global unique index", async () => {
    const s = await setup(), bob = await enrollmentFixture(fixture, fixture.bob.id, true); const reference = `GLOBAL-${randomUUID()}`;
    const receiptId = await readyReceiptFixture(fixture, bob.checkout.id);
    const results = await Promise.allSettled([
      submit({ ...s.value, reference }),
      fixture.asUser(fixture.bob.id, tx => submitPayment(tx, { operationId: randomUUID(), checkoutId: bob.checkout.id, method: "qr_ph",
        amountSentCentavos: 399900, reference: reference.toLowerCase(), receiptId }, bob.checkout.destinationSnapshot as unknown as PaymentDestinationSnapshot)),
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find(r => r.status === "rejected"); expect(failed?.status === "rejected" ? failed.reason : null).toMatchObject({ code: "PAYMENT_REFERENCE_UNAVAILABLE" });
    expect(await fixture.admin.enrollmentPayment.count({ where: { canonicalReference: reference.toUpperCase() } })).toBe(1);
  });

  it("denies private receipt/audit helpers and refuses renewal submission while a cross-kind Pending claim exists", async () => {
    const s = await setup();
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`SELECT public.oak_renewal_payment_receipt(${randomUUID()}::uuid)`)).rejects.toThrow();
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$executeRaw`SELECT public.oak_renewal_payment_audit(${randomUUID()}::uuid)`)).rejects.toThrow();
    await expect(fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`SELECT public.oak_renewal_submit(${s.value.operationId}::uuid,${s.q.id}::uuid,'gcash',399900,'SYNTHETIC',${s.value.receiptId}::uuid,NULL)`)).rejects.toMatchObject({ code: "P2010", meta: { code: "42501" } });
    const original = await fixture.admin.enrollmentPayment.findUniqueOrThrow({ where: { id: s.source.paymentId } });
    expect(await recover(original.operationId)).toBeNull();
    await fixture.admin.enrollmentPayment.create({ data: { checkoutId: s.source.checkoutId, userId: fixture.alice.id, method: "GCASH", amountSentCentavos: 649900,
      reference: "SYNTHETIC-CROSS-KIND", canonicalReference: "SYNTHETIC-CROSS-KIND", operationId: randomUUID(), payloadHash: "a".repeat(64) } });
    await expect(submit(s.value)).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    expect(await fixture.admin.paymentReceipt.findUnique({ where: { id: s.value.receiptId } })).toMatchObject({ paymentId: null });
    expect(await recover(s.q.operationId)).toBeNull();
  });

  it("lists current own renewal statuses separately from original Pending acknowledgements with owned keyset cursors", async () => {
    const s=await setup(),first=await submit(s.value);await rejectPrivileged(first.id);
    const secondQuote=await quote(),second=await submit(await input(secondQuote));
    const base="/api/v1/student/renewals/payments";
    const page=await request(server.app).get(`${base}?limit=1`).set("Authorization",`Bearer ${s.bearer}`);
    expect(page.status).toBe(200);expect(page.headers["cache-control"]).toBe("no-store");expect(page.body.studentId).toBe(fixture.alice.id);
    expect(page.body.items).toHaveLength(1);expect(page.body.items[0].id).toBe(second.id);expect(page.body.nextCursor).toBe(second.id);
    const older=await request(server.app).get(`${base}?limit=1&cursor=${page.body.nextCursor}`).set("Authorization",`Bearer ${s.bearer}`);
    expect(older.status).toBe(200);expect(older.body.items).toMatchObject([{id:first.id,status:"Rejected",version:2}]);expect(older.body.nextCursor).toBeNull();
    expect((await recover(s.value.operationId))?.status).toBe("Pending");
    expect((await request(server.app).get(`${base}?cursor=${first.id}`).set("Authorization",`Bearer ${await token(fixture.bob.id)}`)).status).toBe(409);
    expect((await request(server.app).get(base).set("Authorization",`Bearer ${await token(fixture.actor.id)}`)).status).toBe(403);
    expect((await request(server.app).get(`${base}?userId=${fixture.bob.id}`).set("Authorization",`Bearer ${s.bearer}`)).status).toBe(400);
  });

  it("serializes receipt removal versus submission so only retirement or attachment succeeds",async()=>{
    const s=await setup(),image=await fixture.admin.paymentReceipt.findUniqueOrThrow({where:{id:s.value.receiptId}});
    const receipts=createRenewalReceiptService({client:fixture.runtime,storage:{upload:async()=>{},remove:async()=>{}}});
    const results=await Promise.allSettled([submit(s.value),receipts.remove(s.bearer,{checkoutId:s.q.id,operationId:image.operationId})]);
    expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    const failed=results.find(r=>r.status==="rejected");expect(failed?.status==="rejected"?failed.reason:null).toMatchObject({code:"ENROLLMENT_CONFLICT"});
    const stored=await fixture.admin.paymentReceipt.findUniqueOrThrow({where:{id:image.id}}),count=await fixture.admin.enrollmentPayment.count({where:{purpose:"RENEWAL"}});
    if(count===1){expect(stored.state).toBe("READY");expect(stored.paymentId).not.toBeNull();expect(stored.cleanupPending).toBe(false);}
    else{expect(count).toBe(0);expect(stored).toMatchObject({state:"FAILED",paymentId:null,cleanupPending:true});}
    expect(await fixture.admin.auditLog.count({where:{action:"RENEWAL_PAYMENT_SUBMITTED"}})).toBe(count);expect(await fixture.admin.renewalActivation.count()).toBe(0);
  });

  it("serializes assessment versus submission without silently changing a valid frozen module",async()=>{
    const s=await setup();
    const [claim,assessment]=await Promise.allSettled([submit(s.value),fixture.asUser(fixture.actor.id,async tx=>ownProgress(await changeModuleProgress(tx,fixture.alice.id,"1",
      {operationId:randomUUID(),expectedVersion:1,confirmed:true,assessmentNote:"Synthetic concurrent assessment."},"COMPLETE")))]);
    expect(assessment.status).toBe("fulfilled");
    if(claim.status==="fulfilled"){
      expect(await recover(s.value.operationId)).toEqual(claim.value);expect((await fixture.admin.renewalCheckoutContext.findUniqueOrThrow({where:{checkoutId:s.q.id}})).module).toBe(1);
      expect((await fixture.admin.paymentReceipt.findUniqueOrThrow({where:{id:s.value.receiptId}})).paymentId).toBe(claim.value.id);
    }else{
      expect(claim.reason).toMatchObject({code:"ENROLLMENT_CONFLICT"});expect(await recover(s.value.operationId)).toBeNull();
      expect((await fixture.admin.paymentReceipt.findUniqueOrThrow({where:{id:s.value.receiptId}})).paymentId).toBeNull();expect((await quote()).module).toBe(2);
    }
    expect(await fixture.admin.medicalCreditRedemption.count()).toBe(0);expect(await fixture.admin.renewalActivation.count()).toBe(0);expect(verifyAuditChain(await fixture.admin.auditLog.findMany()).valid).toBe(true);
  });
});
