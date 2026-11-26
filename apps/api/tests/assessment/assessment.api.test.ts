import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { ADMIN_SESSION_COOKIE_NAME } from "../../src/modules/auth/admin-auth.controller.js";
import type { RegistrationStorage } from "../../src/modules/documents/storage.js";
import type { AssessmentEmailSender } from "../../src/lib/email.js";

const fixture = createSecurityDatabase();
let runtime: AppRuntime;
const fixturePassword = "synthetic-fixture-password-only";

function extractCookie(res: request.Response, name: string): string | undefined {
  const cookies = res.headers["set-cookie"];
  if (!cookies) return undefined;
  const cookieList = Array.isArray(cookies) ? cookies : [cookies];
  for (const c of cookieList) {
    const match = new RegExp(`^${name}=([^;]+)`).exec(c);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

describe("Administrator assessment HTTP routes boundary", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => {
    await fixture.reset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    runtime?.close();
  });
  afterAll(async () => {
    await prisma.$disconnect();
    await fixture.close();
  });

  it("reviews an occupied slot, dispatches its change after commit and skips accepted retry emails", async () => {
    const sender = vi.fn<AssessmentEmailSender>().mockResolvedValue({ providerId: randomUUID() });
    runtime = createApp({ assessmentEmail: sender });
    const { appId } = await setupSubmittedApplication();
    const login = await request(runtime.app).post("/api/v1/auth/admin/login").send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
    const cookie = `${ADMIN_SESSION_COOKIE_NAME}=${extractCookie(login, ADMIN_SESSION_COOKIE_NAME)!}`;
    const id = randomUUID();
    const startsAt = new Date(Date.now() + 7 * 86_400_000);
    const endsAt = new Date(startsAt.getTime() + 90 * 60_000);
    const create = { id, operationId: randomUUID(), version: 0, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), capacity: 10, active: true };
    try {
      expect((await request(runtime.app).post("/api/v1/admin/trial-slots").set("Cookie", cookie).send(create)).status).toBe(200);
      await fixture.admin.registrationTrialChoice.create({ data: { applicationId: appId, slotId: id, selectedVersion: 1, selectedStart: startsAt, selectedEnd: endsAt } });
      const review = await request(runtime.app).get(`/api/v1/admin/trial-slots/${id}/change-preview`).set("Cookie", cookie);
      expect(review.status).toBe(200); expect(review.body.applicants).toHaveLength(1);
      const body = { ...create, operationId: randomUUID(), version: 1, startsAt: new Date(startsAt.getTime() + 86_400_000).toISOString(), endsAt: new Date(endsAt.getTime() + 86_400_000).toISOString() };
      expect((await request(runtime.app).post("/api/v1/admin/trial-slots").set("Cookie", cookie).send(body)).status).toBe(400);
      const changed = await request(runtime.app).post("/api/v1/admin/trial-slots").set("Cookie", cookie).send({ ...body, affectedToken: review.body.token, confirmed: true });
      expect(changed.status).toBe(200); expect(sender).toHaveBeenCalledTimes(1);
      const list = await request(runtime.app).get("/api/v1/admin/trial-slots").set("Cookie", cookie);
      expect(list.status).toBe(200); expect(list.body.slots[0].changeEmails).toMatchObject({ sent: 1, pending: 0 });
      expect((await request(runtime.app).post(`/api/v1/admin/trial-slots/${id}/change-emails/retry`).set("Cookie", cookie).send({})).status).toBe(200);
      expect(sender).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.admin.trialSlotChangeEmail.deleteMany({ where: { operation: { slotId: id } } });
      await fixture.admin.trialSlotOperation.deleteMany({ where: { slotId: id } });
      await fixture.admin.registrationTrialChoice.deleteMany({ where: { slotId: id } });
      await fixture.admin.trialSlot.deleteMany({ where: { id } });
    }
  });

  async function setupSubmittedApplication() {
    const appId = randomUUID();
    const consentId = randomUUID();
    const docId = randomUUID();
    const objectKey = `${appId}/${randomUUID()}.png`;

    await fixture.admin.$transaction(async (tx) => {
      await tx.registrationApplication.create({
        data: {
          id: appId,
          userId: fixture.alice.id,
          studentType: "NEW_WHITE_BELT",
          stage: "SUBMITTED",
          status: "NEW",
          startOperationId: randomUUID(),
          submitOperationId: randomUUID(),
          submissionHash: "a".repeat(64),
          submittedAt: new Date("2026-11-07T12:00:00Z"),
        },
      });

      await tx.studentProfile.create({
        data: {
          id: randomUUID(),
          applicationId: appId,
          firstName: "Alice",
          middleName: "Marie",
          surname: "Santos",
          gender: "female",
          dateOfBirth: new Date("2004-03-20"),
          ageAtSubmission: 22,
          mobile: "9171234567",
          houseAndLot: "100 Cedar Rd",
          barangay: "Bambang",
          municipality: "Taguig",
          province: "Metro Manila",
          validIdType: "philid",
        },
      });

      await tx.consentEvidence.create({
        data: {
          id: consentId,
          applicationId: appId,
          operationId: randomUUID(),
          policyVersion: "registration-2026-11-06",
          waiver: true,
          fitness: true,
          terms: true,
        },
      });

      await tx.registrationDocument.create({
        data: {
          id: docId,
          applicationId: appId,
          consentId,
          operationId: randomUUID(),
          slot: "PHOTO_2X2",
          state: "ATTACHED",
          objectKey,
          mimeType: "image/png",
          byteSize: 10240,
          width: 400,
          height: 400,
          checksum: "b".repeat(64),
        },
      });
    });

    return { appId, consentId, docId, objectKey };
  }

  describe("GET /api/v1/admin/registrations", () => {
    it("rejects unauthenticated requests with 401", async () => {
      runtime = createApp();
      const res = await request(runtime.app).get("/api/v1/admin/registrations");
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ code: "UNAUTHENTICATED" });
    });

    it("rejects Student sessions with 403 FORBIDDEN", async () => {
      runtime = createApp();

      // Alice logs in via student endpoint
      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/login")
        .set("X-Client-Platform", "mobile")
        .send({ email: `${fixture.alice.id}@example.test`, password: fixturePassword });
      expect(loginRes.status).toBe(200);
      const studentToken = loginRes.body.sessionToken;

      const res = await request(runtime.app)
        .get("/api/v1/admin/registrations")
        .set("Authorization", `Bearer ${studentToken}`);

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: "FORBIDDEN" });
    });

    it("accepts Admin session via HttpOnly cookie and returns paginated list", async () => {
      runtime = createApp();
      const { appId } = await setupSubmittedApplication();

      // Admin logs in via browser admin endpoint
      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      expect(loginRes.status).toBe(200);

      const cookie = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME);
      expect(cookie).toBeDefined();

      const res = await request(runtime.app)
        .get("/api/v1/admin/registrations")
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`);

      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0]).toMatchObject({
        id: appId,
        applicantName: "Alice Marie Santos",
        email: `${fixture.alice.id}@example.test`,
        studentType: "newly-white-belt",
        status: "New",
      });
    });

    it("accepts Admin session via Bearer header (forwarded by Next.js BFF proxy)", async () => {
      runtime = createApp();
      const { appId } = await setupSubmittedApplication();

      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME)!;

      const res = await request(runtime.app)
        .get("/api/v1/admin/registrations")
        .set("Authorization", `Bearer ${cookie}`);

      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].id).toBe(appId);
    });

    it("rejects invalid query bounds (limit > 50)", async () => {
      runtime = createApp();
      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME)!;

      const res = await request(runtime.app)
        .get("/api/v1/admin/registrations?limit=100")
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`);

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: "VALIDATION_ERROR" });
    });
  });

  describe("GET /api/v1/admin/registrations/:id", () => {
    it("returns full detail for submitted application to Admin", async () => {
      runtime = createApp();
      const { appId, docId } = await setupSubmittedApplication();

      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME)!;

      const res = await request(runtime.app)
        .get(`/api/v1/admin/registrations/${appId}`)
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: appId,
        stage: "SUBMITTED",
        status: "New",
        studentType: "newly-white-belt",
        account: {
          email: `${fixture.alice.id}@example.test`,
        },
        profile: {
          firstName: "Alice",
          surname: "Santos",
          mobile: "9171234567",
        },
      });
      expect(res.body.documents).toHaveLength(1);
      expect(res.body.documents[0]).toMatchObject({
        id: docId,
        slot: "photo2x2",
        mimeType: "image/png",
      });
      // Guarantees no objectKey or checksum leaks
      expect(res.body.documents[0]).not.toHaveProperty("objectKey");
      expect(res.body.documents[0]).not.toHaveProperty("checksum");
    });

    it("returns 403 for non-existent application", async () => {
      runtime = createApp();
      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME)!;

      const res = await request(runtime.app)
        .get(`/api/v1/admin/registrations/${randomUUID()}`)
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`);

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("GET /api/v1/admin/registrations/:id/documents/:documentId", () => {
    it("returns short-lived signed URL for an attached document", async () => {
      const mockStorage: RegistrationStorage = {
        upload: vi.fn(),
        remove: vi.fn(),
        createSignedUrl: vi.fn().mockResolvedValue("https://storage.supabase.co/signed-url-for-doc"),
      };

      runtime = createApp({ assessmentStorage: mockStorage });
      const { appId, docId, objectKey } = await setupSubmittedApplication();

      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME)!;

      const res = await request(runtime.app)
        .get(`/api/v1/admin/registrations/${appId}/documents/${docId}`)
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        signedUrl: "https://storage.supabase.co/signed-url-for-doc",
        expiresInSeconds: 60,
        slot: "photo2x2",
        mimeType: "image/png",
      });
      expect(mockStorage.createSignedUrl).toHaveBeenCalledWith(objectKey, 60);
    });

    it("returns 403 for invalid document ID", async () => {
      const mockStorage: RegistrationStorage = {
        upload: vi.fn(),
        remove: vi.fn(),
        createSignedUrl: vi.fn(),
      };

      runtime = createApp({ assessmentStorage: mockStorage });
      const { appId } = await setupSubmittedApplication();

      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME)!;

      const res = await request(runtime.app)
        .get(`/api/v1/admin/registrations/${appId}/documents/${randomUUID()}`)
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`);

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("POST /api/v1/admin/registrations/:id/trial", () => {
    it("rejects a forged past Manila date without scheduling, audit or email intent", async () => {
      runtime = createApp();
      const { appId } = await setupSubmittedApplication();
      const loginRes = await request(runtime.app).post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME)!;
      const startsAt = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const res = await request(runtime.app).post(`/api/v1/admin/registrations/${appId}/trial`)
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`).send({
          operationId: randomUUID(), startsAt: startsAt.toISOString(),
          endsAt: new Date(startsAt.getTime() + 90 * 60 * 1000).toISOString(),
          timezone: "Asia/Manila", capacity: 10, version: 1, confirmed: true,
        });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(await fixture.admin.trialAssessment.count()).toBe(0);
      expect(await fixture.admin.emailDelivery.count()).toBe(0);
      expect(await fixture.admin.auditLog.count({ where: { action: "TRIAL_SCHEDULED" } })).toBe(0);
      expect(await fixture.admin.registrationApplication.findUnique({ where: { id: appId }, select: { status: true, version: true } }))
        .toEqual({ status: "NEW", version: 1 });
    });

    it("rejects unauthenticated requests with 401", async () => {
      runtime = createApp();
      const res = await request(runtime.app)
        .post(`/api/v1/admin/registrations/${randomUUID()}/trial`)
        .send({
          operationId: randomUUID(),
          startsAt: "2026-11-20T09:00:00.000Z",
          endsAt: "2026-11-20T10:00:00.000Z",
          timezone: "Asia/Manila",
          capacity: 10,
          version: 1,
          confirmed: true,
        });

      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ code: "UNAUTHENTICATED" });
    });

    it("rejects Student caller with 403 FORBIDDEN", async () => {
      runtime = createApp();
      const { appId } = await setupSubmittedApplication();

      const studentLogin = await request(runtime.app)
        .post("/api/v1/auth/login")
        .set("X-Client-Platform", "mobile")
        .send({ email: `${fixture.alice.id}@example.test`, password: fixturePassword });
      const studentToken = studentLogin.body.sessionToken;

      const res = await request(runtime.app)
        .post(`/api/v1/admin/registrations/${appId}/trial`)
        .set("Authorization", `Bearer ${studentToken}`)
        .send({
          operationId: randomUUID(),
          startsAt: "2026-11-20T09:00:00.000Z",
          endsAt: "2026-11-20T10:00:00.000Z",
          timezone: "Asia/Manila",
          capacity: 10,
          version: 1,
          confirmed: true,
        });

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: "FORBIDDEN" });
    });

    it("schedules trial and automatically emails the committed Manila schedule", async () => {
      const emailSender = vi.fn<AssessmentEmailSender>().mockImplementation(async message => {
        const application = await fixture.admin.registrationApplication.findUniqueOrThrow({
          where: { id: appId },
        });
        expect(application.status).toBe("FREE_TRIAL_SCHEDULED");
        expect(message.to).toBe(`${fixture.alice.id}@example.test`);
        expect(message.text).toContain("Asia/Manila");
        expect(message.text).toContain("Please arrive 30 minutes prior to your session");
        expect(message.text).toContain("5:00");
        return { providerId: randomUUID() };
      });
      runtime = createApp({ assessmentEmail: emailSender });
      const { appId } = await setupSubmittedApplication();

      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME)!;

      const res = await request(runtime.app)
        .post(`/api/v1/admin/registrations/${appId}/trial`)
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`)
        .send({
          operationId: randomUUID(),
          startsAt: "2026-11-20T09:00:00.000Z",
          endsAt: "2026-11-20T10:30:00.000Z",
          timezone: "Asia/Manila",
          capacity: 10,
          version: 1,
          confirmed: true,
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        applicationId: appId,
        status: "Free Trial Scheduled",
        version: 2,
        capacity: 10,
        timezone: "Asia/Manila",
        delivery: {
          state: "Sent",
        },
      });
      expect(emailSender).toHaveBeenCalledTimes(1);
      const delivery = await fixture.admin.emailDelivery.findUniqueOrThrow({ where: { id: res.body.delivery.id } });
      expect(delivery.state).toBe("SENT");
    });

    it("keeps a committed trial when email fails and supports explicit delivery retry", async () => {
      const emailSender = vi.fn<AssessmentEmailSender>()
        .mockRejectedValueOnce(new Error("synthetic provider failure"))
        .mockResolvedValue({ providerId: randomUUID() });
      runtime = createApp({ assessmentEmail: emailSender });
      const { appId } = await setupSubmittedApplication();
      const login = await request(runtime.app).post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = `${ADMIN_SESSION_COOKIE_NAME}=${extractCookie(login, ADMIN_SESSION_COOKIE_NAME)!}`;
      const res = await request(runtime.app).post(`/api/v1/admin/registrations/${appId}/trial`)
        .set("Cookie", cookie).send({
          operationId: randomUUID(), version: 1, confirmed: true,
          startsAt: "2026-11-20T09:00:00.000Z", endsAt: "2026-11-20T10:30:00.000Z",
          timezone: "Asia/Manila", capacity: 10,
        });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: "Free Trial Scheduled", delivery: { state: "Failed" } });
      const retry = await request(runtime.app)
        .post(`/api/v1/admin/registrations/${appId}/emails/${res.body.delivery.id}/retry`)
        .set("Cookie", cookie);
      expect(retry.status).toBe(200);
      expect(retry.body.state).toBe("Sent");
      expect(emailSender).toHaveBeenCalledTimes(2);
      expect(emailSender.mock.calls[0]?.[0].idempotencyKey).toBe(emailSender.mock.calls[1]?.[0].idempotencyKey);
    });
  });

  describe("POST /api/v1/admin/registrations/:id/decision", () => {
    it("enforces approval only after scheduled trial (rejects approval on unscheduled with 409)", async () => {
      runtime = createApp();
      const { appId } = await setupSubmittedApplication(); // NEW status, no trial

      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME)!;

      const res = await request(runtime.app)
        .post(`/api/v1/admin/registrations/${appId}/decision`)
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`)
        .send({
          decision: "APPROVE",
          operationId: randomUUID(),
          version: 1,
          confirmed: true,
        });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: "REGISTRATION_CONFLICT" });
    });

    it("approves applicant after scheduled trial, activates account, and allows native student login", async () => {
      const emailSender = vi.fn<AssessmentEmailSender>().mockImplementation(async message => {
        if (message.subject.includes("Approved")) {
          const user = await fixture.admin.user.findUniqueOrThrow({ where: { id: fixture.bob.id } });
          expect(user.status).toBe("ACTIVE");
          expect(message.to).toBe(`${fixture.bob.id}@example.test`);
          expect(message.text).toContain("Your student account is now active");
        }
        return { providerId: randomUUID() };
      });
      runtime = createApp({ assessmentEmail: emailSender });
      const studentUser = fixture.bob;
      const appId = randomUUID();

      // Setup Bob as PENDING_APPROVAL with submitted application
      await fixture.admin.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: studentUser.id },
          data: { status: "PENDING_APPROVAL" },
        });

        await tx.registrationApplication.create({
          data: {
            id: appId,
            userId: studentUser.id,
            studentType: "EXPERIENCED",
            stage: "SUBMITTED",
            status: "NEW",
            version: 1,
            startOperationId: randomUUID(),
            submitOperationId: randomUUID(),
            submissionHash: "9".repeat(64),
            submittedAt: new Date(),
          },
        });
      });

      // Verify Bob CANNOT log in initially (receives ACCOUNT_PENDING_APPROVAL)
      const earlyLogin = await request(runtime.app)
        .post("/api/v1/auth/login")
        .set("X-Client-Platform", "mobile")
        .send({ email: `${studentUser.id}@example.test`, password: fixturePassword });
      expect(earlyLogin.status).toBe(403);
      expect(earlyLogin.body).toMatchObject({ code: "ACCOUNT_PENDING_APPROVAL" });

      // Admin logs in
      const adminLogin = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = extractCookie(adminLogin, ADMIN_SESSION_COOKIE_NAME)!;

      // 1. Admin schedules free trial (transitions status to FREE_TRIAL_SCHEDULED, version becomes 2)
      const trialRes = await request(runtime.app)
        .post(`/api/v1/admin/registrations/${appId}/trial`)
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`)
        .send({
          operationId: randomUUID(),
          startsAt: "2026-11-22T08:00:00.000Z",
          endsAt: "2026-11-22T09:30:00.000Z",
          timezone: "Asia/Manila",
          capacity: 10,
          version: 1,
          confirmed: true,
        });
      expect(trialRes.status).toBe(200);
      expect(trialRes.body.version).toBe(2);

      // 2. Admin records APPROVAL decision (version 2 -> 3)
      const decisionRes = await request(runtime.app)
        .post(`/api/v1/admin/registrations/${appId}/decision`)
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`)
        .send({
          decision: "APPROVE",
          operationId: randomUUID(),
          version: 2,
          confirmed: true,
        });

      expect(decisionRes.status).toBe(200);
      expect(decisionRes.body).toMatchObject({
        applicationId: appId,
        status: "Approved",
        version: 3,
        delivery: {
          state: "Sent",
        },
      });
      expect(emailSender).toHaveBeenCalledTimes(2);
      expect(emailSender.mock.calls[1]?.[0].subject).toContain("Approved");

      // 3. Prove Bob's student account was activated to ACTIVE: Bob can now log in successfully!
      const studentLogin = await request(runtime.app)
        .post("/api/v1/auth/login")
        .set("X-Client-Platform", "mobile")
        .send({ email: `${studentUser.id}@example.test`, password: fixturePassword });
      expect(studentLogin.status).toBe(200);
      expect(studentLogin.body.user).toMatchObject({
        id: studentUser.id,
        role: "STUDENT",
        status: "ACTIVE",
      });
      expect(studentLogin.body).toHaveProperty("sessionToken");
    });

    it("rejects applicant and prevents native student login", async () => {
      runtime = createApp();
      const studentUser = fixture.bob;
      const appId = randomUUID();

      await fixture.admin.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: studentUser.id },
          data: { status: "PENDING_APPROVAL" },
        });

        await tx.registrationApplication.create({
          data: {
            id: appId,
            userId: studentUser.id,
            studentType: "NEW_WHITE_BELT",
            stage: "SUBMITTED",
            status: "NEW",
            version: 1,
            startOperationId: randomUUID(),
            submitOperationId: randomUUID(),
            submissionHash: "0".repeat(64),
            submittedAt: new Date(),
          },
        });
      });

      const adminLogin = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = extractCookie(adminLogin, ADMIN_SESSION_COOKIE_NAME)!;

      const rejectRes = await request(runtime.app)
        .post(`/api/v1/admin/registrations/${appId}/decision`)
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`)
        .send({
          decision: "REJECT",
          operationId: randomUUID(),
          version: 1,
          confirmed: true,
          reason: "Did not pass initial screening",
        });

      expect(rejectRes.status).toBe(200);
      expect(rejectRes.body).toMatchObject({
        applicationId: appId,
        status: "Rejected",
        version: 2,
      });

      // Prove rejected student remains denied on native login
      const loginAttempt = await request(runtime.app)
        .post("/api/v1/auth/login")
        .set("X-Client-Platform", "mobile")
        .send({ email: `${studentUser.id}@example.test`, password: fixturePassword });
      expect(loginAttempt.status).toBe(403);
      expect(loginAttempt.body).toMatchObject({ code: "TRIAL_REJECTED" });
    });
  });

  describe("POST /api/v1/admin/registrations/:id/emails/:deliveryId/retry", () => {
    it("rejects unauthenticated requests with 401", async () => {
      runtime = createApp();
      const res = await request(runtime.app)
        .post(`/api/v1/admin/registrations/${randomUUID()}/emails/${randomUUID()}/retry`);
      expect(res.status).toBe(401);
    });

    it("rejects Student caller with 403 FORBIDDEN", async () => {
      runtime = createApp();
      const { appId } = await setupSubmittedApplication();
      const deliveryId = randomUUID();

      // Alice logs in via student endpoint
      const studentLogin = await request(runtime.app)
        .post("/api/v1/auth/login")
        .set("X-Client-Platform", "mobile")
        .send({ email: `${fixture.alice.id}@example.test`, password: fixturePassword });
      const studentToken = studentLogin.body.sessionToken;

      const res = await request(runtime.app)
        .post(`/api/v1/admin/registrations/${appId}/emails/${deliveryId}/retry`)
        .set("Authorization", `Bearer ${studentToken}`);

      expect(res.status).toBe(403);
    });

    it("retries failed notification for Admin via cookie and returns Sent", async () => {
      const mockEmailSender: AssessmentEmailSender = vi.fn().mockResolvedValue({
        providerId: "resend-api-retry-777",
      });

      runtime = createApp({ assessmentEmail: mockEmailSender });
      const { appId } = await setupSubmittedApplication();
      const deliveryId = randomUUID();

      // Seed a FAILED delivery intent
      await fixture.admin.emailDelivery.create({
        data: {
          id: deliveryId,
          applicationId: appId,
          operationId: randomUUID(),
          kind: "TRIAL",
          eventVersion: 1,
          state: "FAILED",
          attemptCount: 1,
          idempotencyKey: `trial-${appId}-1`,
        },
      });

      // Also seed a trial assessment for the application
      await fixture.admin.trialAssessment.create({
        data: {
          id: randomUUID(),
          applicationId: appId,
          operationId: randomUUID(),
          version: 1,
          startsAt: new Date("2026-11-20T10:00:00Z"),
          endsAt: new Date("2026-11-20T11:30:00Z"),
          timezone: "Asia/Manila",
          capacity: 10,
          scheduledBy: fixture.actor.id,
        },
      });

      // Admin logs in
      const adminLogin = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: fixturePassword });
      const cookie = extractCookie(adminLogin, ADMIN_SESSION_COOKIE_NAME)!;

      const retryRes = await request(runtime.app)
        .post(`/api/v1/admin/registrations/${appId}/emails/${deliveryId}/retry`)
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`);

      expect(retryRes.status).toBe(200);
      expect(retryRes.body).toMatchObject({
        deliveryId,
        state: "Sent",
        attemptCount: 2,
        providerId: "resend-api-retry-777",
      });
      expect(mockEmailSender).toHaveBeenCalledTimes(1);
    });
  });
});
