import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { packageStatusAt } from "../../src/modules/student-home/student-home.service.js";
import { submitPayment } from "../../src/modules/enrollment/enrollment.service.js";
import { decidePayment } from "../../src/modules/payments/payment.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { payableEnrollmentFixture as enrollmentFixture } from "../enrollment/helpers.js";

const fixture = createSecurityDatabase(); let server: AppRuntime;
const destination = { mode: "synthetic" as const,
  gcash: { payeeName: "Synthetic Fixture Payee", assetVersion: "a".repeat(64) },
  qrPh: { payeeName: "Synthetic Fixture Payee", assetVersion: "b".repeat(64) } };
async function pending(bob = false) {
  const userId = bob ? fixture.bob.id : fixture.alice.id;
  const seed = await enrollmentFixture(fixture, userId, bob);
  const payment = await fixture.asUser(userId, tx => submitPayment(tx, { operationId: randomUUID(), checkoutId: seed.checkout.id, receiptId: seed.checkout.id,
    method: "qr_ph", amountSentCentavos: seed.offer.amountDueCentavos, reference: `PAID-HOME-${randomUUID()}` }, destination));
  return { userId, seed, payment };
}
const decision = (id: string, reject = false) => fixture.asUser(fixture.actor.id, tx => decidePayment(tx, id, {
  operationId: randomUUID(), expectedVersion: 1, decision: reject ? "REJECT" : "CONFIRM", confirmed: true,
}));
async function home(userId: string) {
  const token = (await createSession(userId, {}, fixture.runtime)).sessionToken;
  const audits = await fixture.admin.auditLog.count();
  const response = await request(server.app).get("/api/v1/student/home").set("Authorization", `Bearer ${token}`);
  expect(await fixture.admin.auditLog.count()).toBe(audits);
  return response;
}

describe("real own paid Home package and balance", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server?.close());
  afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("allows only Admins to read a bounded directory of enrolled Students and their current balance", async () => {
    const alice = await pending();
    const bob = await pending(true);
    await decision(alice.payment.id);
    await decision(bob.payment.id);
    const path = "/api/v1/admin/students";
    const admin = `Bearer ${(await createSession(fixture.actor.id, {}, fixture.runtime)).sessionToken}`;
    const student = `Bearer ${(await createSession(alice.userId, {}, fixture.runtime)).sessionToken}`;
    const get = (suffix = "") => request(server.app).get(path + suffix).set("Authorization", admin);

    expect((await request(server.app).get(path)).status).toBe(401);
    expect((await request(server.app).get(path).set("Authorization", student)).status).toBe(403);
    expect((await get("?limit=51")).status).toBe(400);
    expect((await get("?type=EXPERIENCED&type=NEW_WHITE_BELT")).status).toBe(400);
    const first = await get("?limit=1");
    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.body.items).toHaveLength(1);
    const next = await get(`?limit=1&cursor=${first.body.nextCursor}`);
    expect(next.body.items).toHaveLength(1);
    expect(next.body.nextCursor).toBeNull();
    expect([first.body.items[0].studentId, next.body.items[0].studentId].sort()).toEqual([alice.userId, bob.userId].sort());

    const filtered = await get("?type=EXPERIENCED&search=bOb");
    expect(filtered.body.items).toEqual([{
      studentId: bob.userId, registrationId: bob.seed.application.id, name: fixture.bob.displayName,
      studentType: "EXPERIENCED", belt: null, promotedAt: null,
      package: { offerCode: bob.seed.offer.code, remainingSessions: 10, status: "active" },
    }]);
    const detail = await get(`/${bob.userId}`);
    expect(detail.body.student).toEqual(filtered.body.items[0]);
    expect((await get(`/${randomUUID()}`)).body).toEqual({ student: null });
  });

  it("projects each type's confirmed frozen terms and 10/0/10 balance without inventing rank/session/progression", async () => {
    const alice = await pending(); const bob = await pending(true);
    const confirmed = await decision(alice.payment.id); await decision(bob.payment.id);
    await fixture.admin.trainingOffer.update({ where: { id: alice.seed.offer.id }, data: { version: 2, amountDueCentavos: 700000 } });
    for (const row of [alice, bob]) {
      const response = await home(row.userId);
      expect(response.status).toBe(200); expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.body.trainingPackage).toMatchObject({ availability: "recorded", value: {
        status: "active", amountDueCentavos: row.seed.offer.amountDueCentavos, frequency: 2, availability: "weekday",
        includesUniform: row.seed.offer.includesUniform, paidSessions: 8, bonusSessions: 2, classMinutes: 90, timezone: "Asia/Manila",
      } });
      expect(response.body.sessionBalance).toEqual({ availability: "recorded", value: {
        packageId: response.body.trainingPackage.value.id, total: 10, used: 0, remaining: 10,
      } });
      expect(response.body.belt).toEqual({ availability: "not-recorded", value: null });
      expect(response.body.moduleProgress).toEqual({ availability: "not-supported", value: null });
      expect(response.body.nextSession).toEqual({ availability: "not-recorded", value: null });
      expect(JSON.stringify(response.body)).not.toMatch(/reference|payloadHash|decisionHash|passwordHash|destination|idempotencyKey/);
    }
    const own = await fixture.asUser(fixture.alice.id, tx => tx.packageEntitlement.findMany({ select: { id: true } }));
    expect(own.map(row => row.id)).toEqual([confirmed.grant!.id]);
    expect(await fixture.admin.packageEntitlement.count()).toBe(2);
  });

  it("keeps Pending/rejected/legacy accounts without a recorded paid package", async () => {
    const row = await pending();
    for (const id of [row.userId, fixture.bob.id]) {
      const response = await home(id);
      expect(response.status).toBe(200);
      expect(response.body.trainingPackage).toEqual({ availability: "not-recorded", value: null });
      expect(response.body.sessionBalance.value).toBeNull();
    }
    await decision(row.payment.id, true);
    expect((await home(row.userId)).body.trainingPackage.value).toBeNull();
    expect(await fixture.admin.packageEntitlement.count()).toBe(0);
  });

  it("retains an expired historical grant/balance without activating, deleting or renewing it", async () => {
    const row = await pending();
    // Privileged setup only for this owned historical fixture; production activation stays database-timed.
    const start = new Date("2020-01-31T02:00:00.000Z"); const end = new Date("2020-02-29T02:00:00.000Z");
    await fixture.admin.enrollmentPayment.update({ where: { id: row.payment.id }, data: {
      status: "CONFIRMED", version: 2, decisionOperationId: randomUUID(), decisionHash: "e".repeat(64), decidedBy: fixture.actor.id, decidedAt: start,
    } });
    const enrollment = await fixture.admin.studentEnrollment.create({ data: { userId: row.userId, applicationId: row.seed.application.id, paymentId: row.payment.id } });
    const grant = await fixture.admin.packageEntitlement.create({ data: { userId: row.userId, enrollmentId: enrollment.id, startsAt: start, endsAt: end } });
    await fixture.admin.registrationApplication.update({ where: { id: row.seed.application.id }, data: { status: "ENROLLED" } });
    const response = await home(row.userId);
    expect(response.status).toBe(200);
    expect(response.body.trainingPackage.value).toMatchObject({ id: grant.id, status: "expired", startsAt: start.toISOString(), endsAt: end.toISOString() });
    expect(response.body.sessionBalance.value).toMatchObject({ total: 10, used: 0, remaining: 10 });
    expect(await fixture.admin.packageEntitlement.count()).toBe(1);
    expect((await fixture.admin.user.findUniqueOrThrow({ where: { id: row.userId } })).status).toBe("ACTIVE");
  });

  it("uses exact start-inclusive/end-exclusive boundaries in production classification", () => {
    const start = new Date("2027-01-31T02:00:00.000Z"); const end = new Date("2027-02-28T02:00:00.000Z");
    expect(packageStatusAt(start, end, new Date(start.getTime() - 1))).toBe("not-started");
    expect(packageStatusAt(start, end, start)).toBe("active");
    expect(packageStatusAt(start, end, new Date(end.getTime() - 1))).toBe("active");
    expect(packageStatusAt(start, end, end)).toBe("expired");
  });
});
