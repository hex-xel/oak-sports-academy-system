import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { submitPayment } from "../../src/modules/enrollment/enrollment.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { payableEnrollmentFixture as enrollmentFixture } from "./helpers.js";

const fixture = createSecurityDatabase();
let server: AppRuntime;
const tokenFor = async (id: string) => (await createSession(id, {}, fixture.runtime)).sessionToken;

describe("Admin payment HTTP permission, strict input and terminal receipt", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server?.close());
  afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  async function pending() {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const destination = { mode: "synthetic" as const,
      gcash: { payeeName: "Synthetic Fixture Payee", assetVersion: "a".repeat(64) },
      qrPh: { payeeName: "Synthetic Fixture Payee", assetVersion: "b".repeat(64) } };
    const payment = await fixture.asUser(fixture.alice.id, tx => submitPayment(tx, {
      operationId: randomUUID(), checkoutId: seed.checkout.id, receiptId: seed.checkout.id, method: "qr_ph", amountSentCentavos: 649900,
      reference: "HTTP-SYNTHETIC-ADMIN", }, destination));
    return payment;
  }

  it("requires a current Admin session for all three endpoints", async () => {
    const payment = await pending(); const student = await tokenFor(fixture.alice.id);
    const paths = ["/api/v1/admin/payments", `/api/v1/admin/payments/${payment.id}`];
    for (const path of paths) {
      expect((await request(server.app).get(path)).status).toBe(401);
      expect((await request(server.app).get(path).set("Authorization", `Bearer ${student}`)).status).toBe(403);
    }
    const path = `/api/v1/admin/payments/${payment.id}/decision`;
    expect((await request(server.app).post(path).send({})).status).toBe(401);
    expect((await request(server.app).post(path).set("Authorization", `Bearer ${student}`).send({})).status).toBe(403);
  });

  it("returns no-store minimal details and rejects forged authority/confirmation/version conflicts", async () => {
    const payment = await pending(); const token = await tokenFor(fixture.actor.id);
    const headers = { Authorization: `Bearer ${token}` };
    const list = await request(server.app).get("/api/v1/admin/payments?status=Pending&limit=1").set(headers);
    expect(list.status).toBe(200); expect(list.headers["cache-control"]).toBe("no-store");
    expect(list.body.items[0].payment.id).toBe(payment.id);
    const detail = await request(server.app).get(`/api/v1/admin/payments/${payment.id}`).set(headers);
    expect(detail.status).toBe(200); expect(detail.body.grant).toBeNull();
    expect(JSON.stringify(detail.body)).not.toMatch(/payloadHash|decisionHash|canonicalReference|passwordHash/);
    for (const query of ["limit=51", "userId=forged", "reference=private", "status=Fake"]) {
      expect((await request(server.app).get(`/api/v1/admin/payments?${query}`).set(headers)).status).toBe(400);
    }
    const path = `/api/v1/admin/payments/${payment.id}/decision`;
    const body = { operationId: randomUUID(), expectedVersion: 1, decision: "CONFIRM", confirmed: true };
    for (const forged of [{ ...body, confirmed: false }, { ...body, totalSessions: 999 }, { ...body, startsAt: new Date().toISOString() }]) {
      expect((await request(server.app).post(path).set(headers).send(forged)).status).toBe(400);
    }
    expect((await request(server.app).post(path).set(headers).send({ ...body, expectedVersion: 2 })).status).toBe(409);
    const confirmed = await request(server.app).post(path).set(headers).send(body);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({ payment: { status: "Confirmed", version: 2 }, grant: { totalSessions: 10, usedSessions: 0 } });
    const retry = await request(server.app).post(path).set(headers).send(body);
    expect(retry.body).toEqual(confirmed.body);
    expect((await request(server.app).post(path).set(headers).send({ ...body, decision: "REJECT" })).status).toBe(409);
    expect(await fixture.admin.packageEntitlement.count()).toBe(1);
  });
});
