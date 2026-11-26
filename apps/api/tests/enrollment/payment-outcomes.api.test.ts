import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { submitPayment } from "../../src/modules/enrollment/enrollment.service.js";
import type { AssessmentEmailSender } from "../../src/lib/email.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { payableEnrollmentFixture as enrollmentFixture } from "./helpers.js";

const fixture = createSecurityDatabase();
let server: AppRuntime | undefined;
const tokenFor = async (id: string) => (await createSession(id, {}, fixture.runtime)).sessionToken;
async function pending() {
  const seed = await enrollmentFixture(fixture, fixture.alice.id);
  return fixture.asUser(fixture.alice.id, tx => submitPayment(tx, { operationId: randomUUID(), checkoutId: seed.checkout.id, receiptId: seed.checkout.id,
    method: "qr_ph", amountSentCentavos: 649900, reference: "SYNTHETIC-NOTIFICATION-HTTP" }, {
    mode: "synthetic", gcash: { payeeName: "Synthetic Fixture Payee", assetVersion: "a".repeat(64) },
    qrPh: { payeeName: "Synthetic Fixture Payee", assetVersion: "b".repeat(64) },
  }));
}

describe("own payment notification HTTP and post-commit delivery", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterEach(() => { server?.close(); server = undefined; });
  afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("sends after activation/claim commit, exposes own durable outcome and never sends again on decision replay", async () => {
    const payment = await pending();
    const sender = vi.fn<AssessmentEmailSender>().mockImplementation(async email => {
      expect(await fixture.admin.packageEntitlement.count()).toBe(1);
      expect(await fixture.admin.paymentOutcome.count()).toBe(1);
      const delivery = await fixture.admin.paymentOutcomeDelivery.findFirstOrThrow();
      expect(delivery.attemptCount).toBe(1); expect(delivery.leaseId).not.toBeNull();
      expect(email.idempotencyKey).toBe(delivery.idempotencyKey);
      return { providerId: randomUUID() };
    });
    server = createApp({ paymentOutcomeEmail: sender });
    const admin = await tokenFor(fixture.actor.id);
    const body = { operationId: randomUUID(), expectedVersion: 1, decision: "CONFIRM", confirmed: true };
    const path = `/api/v1/admin/payments/${payment.id}/decision`;
    const response = await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send(body);
    expect(response.status).toBe(200); expect(response.body.delivery).toMatchObject({ state: "Sent", attemptCount: 1 });
    expect((await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send(body)).body).toEqual(response.body);
    expect(sender).toHaveBeenCalledTimes(1);
    const alice = await tokenFor(fixture.alice.id); const bob = await tokenFor(fixture.bob.id);
    const own = await request(server.app).get("/api/v1/student/notifications").set("Authorization", `Bearer ${alice}`);
    expect(own.status).toBe(200); expect(own.headers["cache-control"]).toBe("no-store");
    expect(own.body).toMatchObject({ studentId: fixture.alice.id, items: [{ paymentId: payment.id, status: "Confirmed" }] });
    expect((await request(server.app).get("/api/v1/student/notifications").set("Authorization", `Bearer ${bob}`)).body.items).toEqual([]);
    expect((await request(server.app).get("/api/v1/student/notifications")).status).toBe(401);
    expect((await request(server.app).get("/api/v1/student/notifications").set("Authorization", `Bearer ${admin}`)).status).toBe(403);
    expect((await request(server.app).get(`/api/v1/student/notifications?userId=${fixture.alice.id}`).set("Authorization", `Bearer ${bob}`)).status).toBe(400);
  });

  it("keeps rejection/outcome on send failure and retries only the matching explicit delivery", async () => {
    const payment = await pending();
    const sender = vi.fn<AssessmentEmailSender>().mockRejectedValueOnce(new Error("Synthetic provider failure"))
      .mockResolvedValue({ providerId: randomUUID() });
    server = createApp({ paymentOutcomeEmail: sender });
    const admin = await tokenFor(fixture.actor.id); const student = await tokenFor(fixture.alice.id);
    const response = await request(server.app).post(`/api/v1/admin/payments/${payment.id}/decision`)
      .set("Authorization", `Bearer ${admin}`).send({ operationId: randomUUID(), expectedVersion: 1, decision: "REJECT", confirmed: true });
    expect(response.status).toBe(200); expect(response.body.payment.status).toBe("Rejected");
    expect(response.body.delivery).toMatchObject({ state: "Failed", attemptCount: 1 });
    const path = `/api/v1/admin/payments/${payment.id}/notifications/${response.body.delivery.id as string}/retry`;
    expect((await request(server.app).post(path).set("Authorization", `Bearer ${student}`).send({})).status).toBe(403);
    expect((await request(server.app).post(`/api/v1/admin/payments/${payment.id}/notifications/${randomUUID()}/retry`)
      .set("Authorization", `Bearer ${admin}`).send({})).status).toBe(403);
    const retry = await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send({});
    expect(retry.status).toBe(200); expect(retry.body).toMatchObject({ state: "Sent", attemptCount: 2 });
    expect((await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send({})).body).toEqual(retry.body);
    expect(sender).toHaveBeenCalledTimes(2);
    expect(await fixture.admin.packageEntitlement.count()).toBe(0);
    expect(await fixture.admin.paymentOutcome.count()).toBe(1);
  });
});
