import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { listAdminOffers, getAdminOffer, updateOfferFee } from "../../src/modules/enrollment/training-admin.service.js";
import { createCheckout, submitPayment } from "../../src/modules/enrollment/enrollment.service.js";
import { decidePayment, getAdminPayment } from "../../src/modules/payments/payment.service.js";
import { verifyAuditChain } from "../../src/modules/audit/audit.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { payableEnrollmentFixture as enrollmentFixture } from "./helpers.js";

const fixture = createSecurityDatabase({ concurrency: true }); let server: AppRuntime;
const defaults = [1, 2, 3].map(value => `00400000-0000-4000-8000-00000000000${value}`);
const renewals = [1, 2, 3].map(value => `00700000-0000-4000-8000-00000000000${value}`);
const destination = { mode: "synthetic" as const, gcash: { payeeName: "Synthetic Fixture Payee", assetVersion: "a".repeat(64) }, qrPh: { payeeName: "Synthetic Fixture Payee", assetVersion: "b".repeat(64) } };
const change = (amountDueCentavos = 700000, expectedVersion = 1) => ({ expectedVersion, amountDueCentavos, confirmed: true as const });
const update = (id: string, amount = 700000) => fixture.asUser(fixture.actor.id, tx => updateOfferFee(tx, id, change(amount)));

describe("restricted versioned Group fee editing", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => { await fixture.reset(); [...defaults, ...renewals].forEach(id => fixture.ownEnrollmentOffer(id)); server = createApp(); });
  afterEach(() => server?.close());
  afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("initializes only approved defaults in design order and never replaces an edited fee", async () => {
    const offers = await fixture.asUser(fixture.actor.id, tx => listAdminOffers(tx));
    expect(offers.map(row => row.offerCode)).toEqual(["MODULE_1_GROUP", "EXPERIENCED_GROUP_UNIFORM", "EXPERIENCED_GROUP_NO_UNIFORM",
      "MODULE_1_GROUP_RENEWAL", "MODULE_2_GROUP_RENEWAL", "EXPERIENCED_GROUP_RENEWAL",
      "EXPERIENCED_ELITE_UNIFORM", "EXPERIENCED_ELITE_NO_UNIFORM", "EXPERIENCED_ELITE_RENEWAL"]);
    expect(offers.map(row => row.amountDueCentavos)).toEqual([649900, 550000, 399900, 399900, 399900, 399900,600000,399900,399900]);
    await update(offers[0]!.id);
    expect((await fixture.asUser(fixture.actor.id, tx => listAdminOffers(tx)))[0]).toMatchObject({ amountDueCentavos: 700000, version: 2 });
    expect(await fixture.admin.trainingOffer.count()).toBe(9);
  });

  it("denies Student/unscoped reads/mutations at service and direct function boundaries", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    await expect(fixture.asUser(fixture.alice.id, tx => listAdminOffers(tx))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.asUser(fixture.alice.id, tx => getAdminOffer(tx, seed.offer.id))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.asUser(fixture.alice.id, tx => updateOfferFee(tx, seed.offer.id, change()))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`SELECT * FROM public.oak_training_fee(${seed.offer.id}::uuid,1,700000,true)`)).rejects.toThrow();
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.oak_training_offers()`).rejects.toThrow();
    expect((await fixture.admin.trainingOffer.findUniqueOrThrow({ where: { id: seed.offer.id } })).version).toBe(1);
  });

  it("changes future checkouts only and confirms the old payment/package at its frozen amount", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    await update(seed.offer.id);
    const input = { operationId: randomUUID(), offerId: seed.offer.id, offerVersion: 1, frequency: 2 as const, availability: "weekday" as const };
    await expect(fixture.asUser(fixture.alice.id, tx => createCheckout(tx, input, destination))).rejects.toMatchObject({ code: "ENROLLMENT_CONFLICT" });
    const next = await fixture.asUser(fixture.alice.id, tx => createCheckout(tx, { ...input, offerVersion: 2 }, destination));
    expect(next.amountDueCentavos).toBe(700000);
    const payment = await fixture.asUser(fixture.alice.id, tx => submitPayment(tx, { operationId: randomUUID(), checkoutId: seed.checkout.id, receiptId: seed.checkout.id,
      method: "qr_ph", amountSentCentavos: 649900, reference: "FROZEN-BEFORE-FEE-CHANGE" }, destination));
    const paid = await fixture.asUser(fixture.actor.id, tx => decidePayment(tx, payment.id, { operationId: randomUUID(), expectedVersion: 1, decision: "CONFIRM", confirmed: true }));
    expect(paid.checkout.amountDueCentavos).toBe(649900); expect(paid.grant?.totalSessions).toBe(10);
    await fixture.asUser(fixture.actor.id, tx => updateOfferFee(tx, seed.offer.id, change(800000, 2)));
    const retained = await fixture.asUser(fixture.actor.id, tx => getAdminPayment(tx, payment.id));
    expect(retained.checkout).toEqual(paid.checkout); expect(retained.grant).toEqual(paid.grant);
    expect(await fixture.admin.packageEntitlement.count()).toBe(1);
    expect((await fixture.admin.enrollmentCheckout.findUniqueOrThrow({ where: { id: seed.checkout.id } })).amountDueCentavos).toBe(649900);
    expect(verifyAuditChain(await fixture.admin.auditLog.findMany()).valid).toBe(true);
  });

  it("has one winner for concurrent stale edits and appends exactly one audited revision", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const results = await Promise.allSettled([update(seed.offer.id, 710000), update(seed.offer.id, 720000)]);
    expect(results.filter(row => row.status === "fulfilled")).toHaveLength(1);
    expect(await fixture.admin.auditLog.count({ where: { action: "TRAINING_OFFER_FEE_UPDATED" } })).toBe(1);
    expect((await fixture.admin.trainingOffer.findUniqueOrThrow({ where: { id: seed.offer.id } })).version).toBe(2);
  });

  it("rolls fee and audit back together and refuses missing confirmation or rule edits", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    await expect(fixture.asUser(fixture.actor.id, async tx => { await updateOfferFee(tx, seed.offer.id, change()); await tx.$queryRaw`SELECT 1/0`; })).rejects.toThrow();
    expect(await fixture.admin.auditLog.count({ where: { action: "TRAINING_OFFER_FEE_UPDATED" } })).toBe(0);
    expect((await fixture.admin.trainingOffer.findUniqueOrThrow({ where: { id: seed.offer.id } })).amountDueCentavos).toBe(649900);
    const forged = { ...change(), includesUniform: false };
    await expect(fixture.asUser(fixture.actor.id, tx => updateOfferFee(tx, seed.offer.id, forged))).rejects.toThrow();
    const rejected = await fixture.asUser(fixture.actor.id, tx => tx.$queryRaw<Array<{ outcome: string }>>`SELECT * FROM public.oak_training_fee(${seed.offer.id}::uuid,1,700000,false)`);
    expect(rejected[0]?.outcome).toBe("INVALID");
    await expect(update(randomUUID())).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("enforces HTTP session/permission, strict body/query and no-store results", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const admin = (await createSession(fixture.actor.id, {}, fixture.runtime)).sessionToken;
    const student = (await createSession(fixture.alice.id, {}, fixture.runtime)).sessionToken;
    const path = `/api/v1/admin/training/offers/${seed.offer.id}`;
    expect((await request(server.app).get("/api/v1/admin/training/offers")).status).toBe(401);
    expect((await request(server.app).get("/api/v1/admin/training/offers").set("Authorization", `Bearer ${student}`)).status).toBe(403);
    expect((await request(server.app).patch(path).set("Authorization", `Bearer ${student}`).send(change())).status).toBe(403);
    for (const body of [{ ...change(), confirmed: false }, { ...change(), amountDueCentavos: 0 }, { ...change(), amountDueCentavos: 1.5 }, { ...change(), enabled: false }]) {
      expect((await request(server.app).patch(path).set("Authorization", `Bearer ${admin}`).send(body)).status).toBe(400);
    }
    expect((await request(server.app).get("/api/v1/admin/training/offers?userId=foreign").set("Authorization", `Bearer ${admin}`)).status).toBe(400);
    const saved = await request(server.app).patch(path).set("Authorization", `Bearer ${admin}`).send(change());
    expect(saved.status).toBe(200); expect(saved.headers["cache-control"]).toBe("no-store");
    expect(saved.body.offer).toMatchObject({ amountDueCentavos: 700000, version: 2 });
    expect((await request(server.app).patch(path).set("Authorization", `Bearer ${admin}`).send(change())).status).toBe(409);
  });
});
