import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createSecurityDatabase } from "../helpers/db.js";

const fixture = createSecurityDatabase();
let server: AppRuntime;

async function tokenFor(userId: string): Promise<string> {
  return (await createSession(userId, {}, fixture.runtime)).sessionToken;
}

async function registration(userId: string, firstName: string, experienced = false, minor = false): Promise<string> {
  const id = randomUUID();
  await fixture.admin.registrationApplication.create({ data: {
    id, userId, studentType: experienced ? "EXPERIENCED" : "NEW_WHITE_BELT",
    stage: "SUBMITTED", status: "APPROVED", startOperationId: randomUUID(),
    submitOperationId: randomUUID(), submittedAt: new Date(), approvedAt: new Date(),
    submissionHash: "a".repeat(64),
    profile: { create: {
      firstName, surname: "Synthetic", gender: "female",
      dateOfBirth: minor ? new Date(new Date().setUTCFullYear(new Date().getUTCFullYear() - 10)) : new Date("2000-01-01"),
      ageAtSubmission: minor ? 10 : 26, mobile: "9171234567", houseAndLot: "Synthetic address",
      barangay: "Bambang", municipality: "Taguig", province: "Metro Manila", validIdType: "philid",
      ...(minor && { guardianName: "Synthetic Guardian", guardianRelationship: "parent",
        guardianOccupation: "Engineer", guardianContact: "9181234567" }),
    } },
  } });
  return id;
}

describe("Student Home own-account HTTP and restricted RLS boundary", () => {
  beforeAll(async () => {
    await fixture.connect();
    // This feature must fail closed if its new policy migration was not deployed.
    const rows = await fixture.admin.$queryRaw<Array<{ migration_name: string }>>`
      SELECT migration_name FROM public._prisma_migrations
      WHERE migration_name = '20261109090000_student_home_self_read'
        AND finished_at IS NOT NULL AND rolled_back_at IS NULL`;
    if (rows.length !== 1) throw new Error("Apply the Student Home migration to the guarded local test database first.");
  });
  beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server?.close());
  afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("saves own profile contact and guardian details with locked identity and row isolation", async () => {
    await registration(fixture.alice.id, "Alice", false, true);
    const otherApplication = await registration(fixture.bob.id, "Bob");
    const authorization = `Bearer ${await tokenFor(fixture.alice.id)}`;
    const path = "/api/v1/student/profile";
    const read = await request(server.app).get(path).set("Authorization", authorization);
    expect(read.status).toBe(200);
    expect(read.headers["cache-control"]).toBe("no-store");
    expect(read.body).toMatchObject({ studentId: fixture.alice.id, profile: {
      firstName: "Alice", guardian: { name: "Synthetic Guardian" },
    } });

    const contact = { mobile: "9191234567", houseAndLot: "New synthetic address",
      barangay: "Bambang", municipality: "Taguig", province: "Metro Manila" };
    const guardian = { name: "Updated Guardian", relationship: "parent", occupation: "Teacher", contact: "9181234567" };
    const write = (expectedStudentId: string, values: object) => request(server.app).patch(path)
      .set("Authorization", authorization).send({ expectedStudentId, contact: values });
    expect((await write(fixture.alice.id, contact)).status).toBe(400);
    expect((await write(fixture.alice.id, { ...contact, guardian, firstName: "Changed" })).status).toBe(400);
    expect((await write(fixture.bob.id, { ...contact, guardian })).status).toBe(403);
    const saved = await write(fixture.alice.id, { ...contact, guardian });
    expect(saved.status).toBe(200);
    expect(saved.body.profile).toMatchObject({ ...contact, guardian, firstName: "Alice" });
    const reopened = await request(server.app).get(path).set("Authorization", authorization);
    expect(reopened.body).toEqual(saved.body);

    await fixture.asUser(fixture.alice.id, async tx => {
      const outside = await tx.studentProfile.updateMany({ where: { applicationId: otherApplication }, data: { mobile: contact.mobile } });
      expect(outside.count).toBe(0);
    });
    expect((await fixture.admin.studentProfile.findUniqueOrThrow({
      where: { applicationId: otherApplication },
    })).mobile).toBe("9171234567");
  });

  it("returns only each Student's own recorded name/type with no fabricated training records", async () => {
    await registration(fixture.alice.id, "Alice");
    await registration(fixture.bob.id, "Bob", true);
    for (const [user, name, type] of [
      [fixture.alice, "Alice", "newly-white-belt"], [fixture.bob, "Bob", "experienced"],
    ] as const) {
      const res = await request(server.app).get("/api/v1/student/home")
        .set("Authorization", `Bearer ${await tokenFor(user.id)}`);
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body).toEqual({
        student: { id: user.id, greetingName: name, studentType: type }, profileStatus: "recorded",
        belt: { availability: "not-recorded", value: null },
        trainingPackage: { availability: "not-recorded", value: null },
        sessionBalance: { availability: "not-recorded", value: null },
        moduleProgress: { availability: "not-supported", value: null },
        nextSession: { availability: "not-recorded", value: null }, retrievedAt: expect.any(String),
      });
      expect(new Date(res.body.retrievedAt).toISOString()).toBe(res.body.retrievedAt);
    }
  });

  it("enforces own-row visibility without application-level query filters", async () => {
    const own = await registration(fixture.alice.id, "Alice");
    const other = await registration(fixture.bob.id, "Bob", true);
    await fixture.asUser(fixture.alice.id, async tx => {
      expect((await tx.registrationApplication.findMany({ select: { id: true } })).map(row => row.id)).toEqual([own]);
      expect((await tx.studentProfile.findMany({ select: { applicationId: true } })).map(row => row.applicationId)).toEqual([own]);
      expect(await tx.studentProfile.findUnique({ where: { applicationId: other } })).toBeNull();
      expect(await tx.registrationApplication.findUnique({ where: { id: other } })).toBeNull();
    });
    expect(await fixture.runtime.studentProfile.count()).toBe(0);
    expect(await fixture.runtime.registrationApplication.count()).toBe(0);
  });

  it("supports legacy accounts without exposing email as the greeting", async () => {
    await fixture.admin.user.update({ where: { id: fixture.alice.id }, data: { displayName: "   " } });
    const res = await request(server.app).get("/api/v1/student/home")
      .set("Authorization", `Bearer ${await tokenFor(fixture.alice.id)}`);
    expect(res.status).toBe(200);
    expect(res.body.student).toEqual({ id: fixture.alice.id, greetingName: "Student", studentType: null });
    expect(res.body.profileStatus).toBe("not-recorded");
  });

  it("does not expose draft profile/type even for its owner", async () => {
    const id = await registration(fixture.alice.id, "Private Draft");
    await fixture.admin.registrationApplication.update({ where: { id }, data: {
      stage: "DRAFT", status: "NEW", submittedAt: null, submitOperationId: null,
      submissionHash: null, approvedAt: null,
    } });
    const res = await request(server.app).get("/api/v1/student/home")
      .set("Authorization", `Bearer ${await tokenFor(fixture.alice.id)}`);
    expect(res.status).toBe(200);
    expect(res.body.student.studentType).toBeNull();
    expect(res.body.profileStatus).toBe("not-recorded");
    expect(JSON.stringify(res.body)).not.toContain("Private Draft");
  });

  it("denies Admin access despite its SELF_READ permission", async () => {
    const res = await request(server.app).get("/api/v1/student/home")
      .set("Authorization", `Bearer ${await tokenFor(fixture.actor.id)}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("FORBIDDEN");
    expect(res.body).not.toHaveProperty("student");
  });

  it.each(["missing", "unknown", "registration-proof", "revoked", "expired", "pending", "suspended", "unverified"])(
    "denies %s identity without leaking a summary", async mode => {
      const token = await tokenFor(fixture.alice.id);
      if (mode === "revoked") await fixture.admin.session.updateMany({ where: { userId: fixture.alice.id }, data: { revokedAt: new Date() } });
      if (mode === "expired") await fixture.admin.$executeRaw`UPDATE public.sessions SET
        "idleExpiresAt" = clock_timestamp() AT TIME ZONE 'UTC' WHERE "userId" = ${fixture.alice.id}::uuid`;
      if (mode === "pending" || mode === "suspended") await fixture.admin.user.update({
        where: { id: fixture.alice.id }, data: { status: mode === "pending" ? "PENDING_APPROVAL" : "SUSPENDED" },
      });
      if (mode === "unverified") await fixture.admin.user.update({ where: { id: fixture.alice.id }, data: { emailVerifiedAt: null } });
      const call = request(server.app).get("/api/v1/student/home");
      if (mode === "registration-proof") call.set("X-Registration-Token", "a".repeat(43));
      else if (mode !== "missing") call.set("Authorization", `Bearer ${mode === "unknown" ? "b".repeat(64) : token}`);
      const res = await call;
      expect(res.status).toBe(401);
      expect(res.body).not.toHaveProperty("student");
    },
  );

  it.each(["?userId=other", "?activity=invalid", "?activity=background&activity=interactive"])(
    "rejects unrecognized or ambiguous query %s", async query => {
      const res = await request(server.app).get(`/api/v1/student/home${query}`)
        .set("Authorization", `Bearer ${await tokenFor(fixture.alice.id)}`);
      expect(res.status).toBe(400);
    },
  );

  it("does not renew on background/failed requests, but renews a successful explicit refresh", async () => {
    const token = await tokenFor(fixture.alice.id);
    // Keep simulated inactivity after creation (sessions_idle_bounds, migration
    // 20261105090200_session_idle_expiry) while making renewal observable.
    await fixture.admin.$executeRaw`UPDATE public.sessions SET
      "createdAt" = (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '2 minutes',
      "lastActivityAt" = (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '1 minute',
      "idleExpiresAt" = (statement_timestamp() AT TIME ZONE 'UTC') + INTERVAL '5 minutes'
      WHERE "userId" = ${fixture.alice.id}::uuid`;
    const sessions = () => fixture.admin.session.findMany({ where: { userId: fixture.alice.id }, orderBy: { id: "asc" } });
    const before = await sessions();
    const background = await request(server.app).get("/api/v1/student/home").set("Authorization", `Bearer ${token}`);
    expect(background.status).toBe(200);
    expect(await sessions()).toEqual(before);
    const failed = await request(server.app).get("/api/v1/student/home?activity=interactive&userId=other")
      .set("Authorization", `Bearer ${token}`);
    expect(failed.status).toBe(400);
    expect(await sessions()).toEqual(before);
    const interactive = await request(server.app).get("/api/v1/student/home?activity=interactive")
      .set("Authorization", `Bearer ${token}`);
    expect(interactive.status).toBe(200);
    expect((await sessions()).some(row => before.some(old => old.id === row.id && row.lastActivityAt > old.lastActivityAt))).toBe(true);
  });
});
