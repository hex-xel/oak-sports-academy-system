import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { enrollmentFixture, readyReceiptFixture } from "./helpers.js";

const fixture = createSecurityDatabase();
let server: AppRuntime;
const defaults = ["00400000-0000-4000-8000-000000000001", "00400000-0000-4000-8000-000000000002", "00400000-0000-4000-8000-000000000003"];
const tokenFor = async (userId: string) => (await createSession(userId, {}, fixture.runtime)).sessionToken;

describe("protected Student enrollment HTTP", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => { await fixture.reset(); defaults.forEach(id => fixture.ownEnrollmentOffer(id)); server = createApp(); });
  afterEach(() => { server?.close(); vi.unstubAllEnvs(); });
  afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  async function checkout() {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const token = await tokenFor(fixture.alice.id);
    const input = { operationId: randomUUID(), offerId: seed.offer.id, offerVersion: 1, frequency: 2, availability: "weekday" };
    const response = await request(server.app).post("/api/v1/student/enrollment/checkouts").set("Authorization", `Bearer ${token}`).send(input);
    expect(response.status).toBe(200);
    await readyReceiptFixture(fixture, response.body.checkout.id as string);
    return { token, input, response, checkoutId: response.body.checkout.id as string };
  }

  it("serves account-bound catalog and own immutable checkout/payment receipts without private fields", async () => {
    const own = await checkout();
    const offers = await request(server.app).get("/api/v1/student/training/offers").set("Authorization", `Bearer ${own.token}`);
    expect(offers.status).toBe(200);
    expect(offers.body).toMatchObject({ studentId: fixture.alice.id, destination: { mode: "synthetic" } });
    expect(offers.body.offers.map((offer: { offerCode: string }) => offer.offerCode)).toEqual(["MODULE_1_GROUP"]);
    expect(offers.headers["cache-control"]).toBe("no-store");
    const claim = { operationId: randomUUID(), checkoutId: own.checkoutId, receiptId: own.checkoutId, method: "qr_ph", amountSentCentavos: 649900, reference: "HTTP-SYNTHETIC-1" };
    const submitted = await request(server.app).post("/api/v1/student/payments").set("Authorization", `Bearer ${own.token}`).send(claim);
    expect(submitted.status).toBe(200);
    expect(submitted.body).toMatchObject({ studentId: fixture.alice.id, payment: { status: "Pending", amountSentCentavos: 649900, checkoutId: own.checkoutId } });
    const replay = await request(server.app).post("/api/v1/student/payments").set("Authorization", `Bearer ${own.token}`).send(claim);
    expect(replay.body).toEqual(submitted.body);
    for (const value of [offers.body, own.response.body, submitted.body]) {
      expect(JSON.stringify(value)).not.toMatch(/payloadHash|canonicalReference|passwordHash|decisionHash|operationId/);
    }
    expect(await fixture.admin.packageEntitlement.count()).toBe(0);
  });

  it("rejects absent sessions and Admin-as-Student on all four routes", async () => {
    const admin = await tokenFor(fixture.actor.id);
    for (const path of ["/student/training/offers", "/student/payments"]) {
      expect((await request(server.app).get(`/api/v1${path}`)).status).toBe(401);
      expect((await request(server.app).get(`/api/v1${path}`).set("Authorization", `Bearer ${admin}`)).status).toBe(403);
    }
    for (const path of ["/student/enrollment/checkouts", "/student/payments"]) {
      expect((await request(server.app).post(`/api/v1${path}`).send({})).status).toBe(401);
      expect((await request(server.app).post(`/api/v1${path}`).set("Authorization", `Bearer ${admin}`).send({})).status).toBe(403);
    }
  });

  it("rejects forged choices/authority, arbitrary queries and mismatched amounts", async () => {
    const own = await checkout();
    const headers = { Authorization: `Bearer ${own.token}` };
    expect((await request(server.app).post("/api/v1/student/enrollment/checkouts").set(headers).send({ ...own.input, operationId: randomUUID(), userId: fixture.bob.id })).status).toBe(400);
    expect((await request(server.app).get(`/api/v1/student/payments?userId=${fixture.bob.id}`).set(headers)).status).toBe(400);
    expect((await request(server.app).get("/api/v1/student/payments?limit=51").set(headers)).status).toBe(400);
    const claim = { operationId: randomUUID(), checkoutId: own.checkoutId, receiptId: own.checkoutId, method: "qr_ph", amountSentCentavos: 1, reference: "SYNTHETIC-INVALID-AMOUNT" };
    const mismatch = await request(server.app).post("/api/v1/student/payments").set(headers).send(claim);
    expect(mismatch.status).toBe(400); expect(mismatch.body.code).toBe("PAYMENT_AMOUNT_MISMATCH");
    expect((await request(server.app).post("/api/v1/student/payments").set(headers).send({ ...claim, status: "Confirmed" })).status).toBe(400);
    expect(await fixture.admin.enrollmentPayment.count()).toBe(0);
  });

  it("keeps own history isolated and rejects foreign checkout/cursor claims", async () => {
    const own = await checkout();
    const claim = { operationId: randomUUID(), checkoutId: own.checkoutId, receiptId: own.checkoutId, method: "qr_ph", amountSentCentavos: 649900, reference: "HTTP-ISOLATION" };
    const receipt = await request(server.app).post("/api/v1/student/payments").set("Authorization", `Bearer ${own.token}`).send(claim);
    const bob = await tokenFor(fixture.bob.id);
    await enrollmentFixture(fixture, fixture.bob.id, true);
    const history = await request(server.app).get("/api/v1/student/payments?limit=20").set("Authorization", `Bearer ${bob}`);
    expect(history.body).toEqual({ studentId: fixture.bob.id, items: [], nextCursor: null });
    expect((await request(server.app).get(`/api/v1/student/payments?cursor=${receipt.body.payment.id}`).set("Authorization", `Bearer ${bob}`)).status).toBe(409);
    expect((await request(server.app).post("/api/v1/student/payments").set("Authorization", `Bearer ${bob}`).send({ ...claim, operationId: randomUUID() })).status).toBe(409);
  });

  it("disables synthetic production payment while preserving history and original receipt recovery", async () => {
    const own = await checkout();
    const headers = { Authorization: `Bearer ${own.token}` };
    const claim = { operationId: randomUUID(), checkoutId: own.checkoutId, receiptId: own.checkoutId, method: "qr_ph", amountSentCentavos: 649900, reference: "HTTP-RECOVERY" };
    const first = await request(server.app).post("/api/v1/student/payments").set(headers).send(claim);
    vi.stubEnv("NODE_ENV", "production");
    const catalog = await request(server.app).get("/api/v1/student/training/offers").set(headers);
    expect(catalog.status).toBe(200); expect(catalog.body.destination).toBeNull();
    expect((await request(server.app).post("/api/v1/student/enrollment/checkouts").set(headers).send(own.input)).status).toBe(503);
    expect((await request(server.app).post("/api/v1/student/payments").set(headers).send(claim)).body).toEqual(first.body);
    expect((await request(server.app).get("/api/v1/student/payments").set(headers)).status).toBe(200);
  });

  it("renews only successful explicit activity, never passive history or failed payment", async () => {
    const own = await checkout();
    const headers = { Authorization: `Bearer ${own.token}` };
    await fixture.admin.$executeRaw`UPDATE public.sessions SET
      "createdAt"=(statement_timestamp() AT TIME ZONE 'UTC')-INTERVAL '2 minutes',
      "lastActivityAt"=(statement_timestamp() AT TIME ZONE 'UTC')-INTERVAL '1 minute',
      "idleExpiresAt"=(statement_timestamp() AT TIME ZONE 'UTC')+INTERVAL '5 minutes'
      WHERE "userId"=${fixture.alice.id}::uuid`;
    const session = () => fixture.admin.session.findFirstOrThrow({ where: { userId: fixture.alice.id }, orderBy: { idleExpiresAt: "asc" } });
    const before = await session();
    expect((await request(server.app).get("/api/v1/student/payments").set(headers)).status).toBe(200);
    expect((await session()).lastActivityAt).toEqual(before.lastActivityAt);
    expect((await request(server.app).post("/api/v1/student/payments").set(headers).send({})).status).toBe(400);
    expect((await session()).lastActivityAt).toEqual(before.lastActivityAt);
    expect((await request(server.app).get("/api/v1/student/payments?activity=interactive").set(headers)).status).toBe(200);
    const renewed = await fixture.admin.session.findMany({ where: { userId: fixture.alice.id } });
    expect(renewed.some(row => row.lastActivityAt > before.lastActivityAt)).toBe(true);
  });
});
