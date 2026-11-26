import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { enrollmentFixture } from "./helpers.js";
import { imageValidationFixtures } from "../../scripts/helpers/image-validation-fixtures.js";

const fixture = createSecurityDatabase(); let runtime: AppRuntime;
const storage = { upload: vi.fn<(...args: unknown[]) => Promise<void>>(), remove: vi.fn<(...args: unknown[]) => Promise<void>>() };
const path = "/api/v1/student/payment-receipts";
const put = (checkout: string, token?: string) => {
  const req = request(runtime.app).put(path).set("Content-Type", "image/png").set("X-File-Extension", "png")
    .set("X-Checkout-Id", checkout).set("X-Receipt-Operation-Id", randomUUID());
  return token ? req.set("Authorization", `Bearer ${token}`) : req;
};

describe("mounted bounded private receipt upload", () => {
  beforeAll(() => fixture.connect()); beforeEach(async () => {
    await fixture.reset(); storage.upload.mockReset().mockResolvedValue(); storage.remove.mockReset().mockResolvedValue();
    runtime = createApp({ paymentReceiptStorage: storage });
  });
  afterEach(() => runtime.close()); afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });
  it("denies missing session, Admin and foreign checkout before provider work", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const admin = (await createSession(fixture.actor.id, {}, fixture.runtime)).sessionToken;
    const bob = (await createSession(fixture.bob.id, {}, fixture.runtime)).sessionToken;
    expect((await put(seed.checkout.id).send(Buffer.alloc(6000))).status).toBe(401);
    expect((await put(seed.checkout.id, admin).send(Buffer.alloc(6000))).status).toBe(403);
    expect((await put(seed.checkout.id, bob).send(Buffer.alloc(6000))).status).toBe(403);
    expect(storage.upload).not.toHaveBeenCalled();
  });
  it("returns only Ready identity with no-store for a genuine image", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const token = (await createSession(fixture.alice.id, {}, fixture.runtime)).sessionToken;
    const image = (await imageValidationFixtures()).find(row => row.accepted && row.input.mimeType === "image/png")!.input;
    const response = await put(seed.checkout.id, token).send(image.bytes);
    expect(response.status).toBe(200); expect(Object.keys(response.body).sort()).toEqual(["receiptId", "state"]);
    expect(response.body.state).toBe("Ready"); expect(response.headers["cache-control"]).toBe("no-store");
    expect(storage.upload).toHaveBeenCalledTimes(1); expect(await fixture.admin.enrollmentPayment.count()).toBe(0);
  });
  it("rejects spoofed and oversized bytes with safe errors", async () => {
    const seed = await enrollmentFixture(fixture, fixture.alice.id);
    const token = (await createSession(fixture.alice.id, {}, fixture.runtime)).sessionToken;
    const invalid = await put(seed.checkout.id, token).send(Buffer.alloc(6000));
    expect(invalid.status).toBe(400); expect(invalid.body.code).toBe("UPLOAD_INVALID");
    const huge = await put(seed.checkout.id, token).send(Buffer.alloc(5 * 1024 * 1024 + 1));
    expect(huge.status).toBe(413); expect(storage.upload).not.toHaveBeenCalled();
    expect(JSON.stringify(huge.body)).not.toMatch(/Prisma|stack|objectKey|checksum/);
  });
});
