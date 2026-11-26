import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SchedulingDraftReceipt, SchedulingPublicationReceipt } from "@oak/shared";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createTrainingDraft, publishTrainingSession, cancelTrainingSession } from "../../src/modules/scheduling/scheduling.service.js";
import { paidSchedulingFixture } from "./helpers.js";
import { createSecurityDatabase } from "../helpers/db.js";
const fixture = createSecurityDatabase(); let server: AppRuntime;
function operation() { const id = randomUUID(); fixture.ownSchedulingRecord("scheduling_operations", id); return id; }
function own(row: SchedulingDraftReceipt | SchedulingPublicationReceipt) {
  fixture.ownSchedulingRecord("group_training_sessions", row.targetId); fixture.ownSchedulingRecord("schedule_revisions", row.revisionId);
  row.assignmentIds.forEach(id => fixture.ownSchedulingRecord("session_assignments", id));
  if ("eventIds" in row) row.eventIds.forEach(id => fixture.ownSchedulingRecord("schedule_recipient_events", id));
  return row;
}
function monday(iso: string) { const date = new Date(Date.parse(iso) + 8 * 3_600_000); date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7); return date.toISOString().slice(0, 10); }
async function snapshot() {
  return { sessions: await fixture.admin.groupTrainingSession.findMany({ orderBy: { id: "asc" } }), assignments: await fixture.admin.sessionAssignment.findMany({ orderBy: { id: "asc" } }),
    revisions: await fixture.admin.scheduleRevision.findMany({ orderBy: { id: "asc" } }), receipts: await fixture.admin.schedulingOperation.findMany({ orderBy: { operationId: "asc" } }),
    events: await fixture.admin.scheduleRecipientEvent.findMany({ orderBy: { id: "asc" } }), grants: await fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } }),
    payments: await fixture.admin.enrollmentPayment.findMany({ orderBy: { id: "asc" } }), checkouts: await fixture.admin.enrollmentCheckout.findMany({ orderBy: { id: "asc" } }),
    enrollments: await fixture.admin.studentEnrollment.findMany({ orderBy: { id: "asc" } }), audit: await fixture.admin.auditLog.findMany({ orderBy: { id: "asc" } }) };
}
async function ready(mode: "published" | "draft" | "full" = "published", fixedCount = 0, clock: { confirmationAt?: Date } = {}) {
  const seed = await paidSchedulingFixture(fixture, 4, clock); const classes: Array<SchedulingDraftReceipt | SchedulingPublicationReceipt> = [];
  for (let index = 0; index < 2; index++) {
    const draft = own(await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, {
      ...seed.input, capacity: mode === "full" && index === 1 ? 3 : 10,
      studentIds: index < fixedCount ? seed.studentIds.slice(0, 3) : seed.studentIds.slice(1),
      operationId: operation(), startsAt: new Date(Date.parse(seed.input.startsAt) + index * 2 * 3_600_000).toISOString(),
    })));
    classes.push(index === 1 && mode === "draft" ? draft : own(await fixture.asUser(fixture.actor.id, tx => publishTrainingSession(tx, draft.targetId,
      { operationId: operation(), expectedVersion: 1, confirmed: true }))));
  }
  const bearer = (await createSession(fixture.actor.id, {}, fixture.runtime)).sessionToken;
  const body = { studentId: fixture.alice.id, weekStart: monday(seed.input.startsAt) };
  const post = () => request(server.app).post("/api/v1/admin/schedule/recommendations").set("Authorization", `Bearer ${bearer}`).send(body);
  return { ...seed, classes, post, body, bearer };
}
describe("Admin-only read-only exact-week recommendations", () => {
  beforeAll(() => fixture.connect()); beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server.close()); afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });
  it.each([false, true])("returns exactly the paid frequency without business writes, retaining fixed=%s", async fixed => {
    const seed = await paidSchedulingFixture(fixture, 4); const sessions: string[] = [];
    for (let index = 0; index < 2; index++) {
      const studentIds = fixed && index === 0 ? seed.studentIds.slice(0, 3) : seed.studentIds.slice(1);
      const draft = own(await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, { ...seed.input, studentIds, operationId: operation(), startsAt: new Date(Date.parse(seed.input.startsAt) + index * 2 * 3_600_000).toISOString() })));
      const published = own(await fixture.asUser(fixture.actor.id, tx => publishTrainingSession(tx, draft.targetId, { operationId: operation(), expectedVersion: 1, confirmed: true }))); sessions.push(published.targetId);
    }
    const token = (await createSession(fixture.actor.id, {}, fixture.runtime)).sessionToken; const before = await snapshot();
    const started = performance.now();
    const result = await request(server.app).post("/api/v1/admin/schedule/recommendations").set("Authorization", `Bearer ${token}`).send({ studentId: fixture.alice.id, weekStart: monday(seed.input.startsAt) });
    const httpMilliseconds = Number((performance.now() - started).toFixed(3));
    expect(result.status).toBe(200); expect(result.headers["cache-control"]).toBe("no-store");
    expect(result.body).toMatchObject({ studentId: fixture.alice.id, targetCount: 2, totalScore: 4 }); expect(result.body.selections.map((row: { sessionId: string }) => row.sessionId)).toEqual(sessions);
    expect(result.body.selections.filter((row: { fixed: boolean }) => row.fixed)).toHaveLength(fixed ? 1 : 0);
    expect(result.body.computationMilliseconds).toBeGreaterThanOrEqual(0); expect(await snapshot()).toEqual(before);
    console.info("Synthetic recommendation HTTP timing", JSON.stringify({ fixed, candidates: 2,
      coreMilliseconds: result.body.computationMilliseconds, httpMilliseconds,
      scope: "Local Supertest HTTP including auth, DB retrieval/filtering and serialization; excludes browser/network/UI" }));
    expect(JSON.stringify(result.body)).not.toMatch(/eligibilitySnapshot|entitlementId|requestHash|roster|passwordHash|dateOfBirth/);
  });
  it("returns explicit no-feasible guidance and rejects Student, custom weights and non-Monday requests", async () => {
    const seed = await paidSchedulingFixture(fixture, 4); const weekStart = monday(seed.input.startsAt);
    const admin = (await createSession(fixture.actor.id, {}, fixture.runtime)).sessionToken;
    const student = (await createSession(fixture.alice.id, {}, fixture.runtime)).sessionToken;
    const body = { studentId: fixture.alice.id, weekStart };
    const post = (token: string, input: object) => request(server.app).post("/api/v1/admin/schedule/recommendations").set("Authorization", `Bearer ${token}`).send(input);
    const empty = await post(admin, body); expect(empty.status).toBe(409); expect(empty.body.code).toBe("NO_FEASIBLE_SCHEDULE");
    expect((await post(student, body)).status).toBe(403);
    expect((await post(admin, { ...body, weights: [3] })).status).toBe(400);
    expect((await post(admin, { ...body, weekStart: new Date(Date.parse(`${weekStart}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) })).status).toBe(400);
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`SELECT * FROM public.oak_schedule_recommendation_inputs(${fixture.alice.id}::uuid,${weekStart}::date)`)).rejects.toMatchObject({ code: "P2010", meta: { code: "42501" } });
  });

  it.each(["draft", "full"] as const)("never suggests a %s class to complete exact q", async mode => {
    const seed = await ready(mode); const before = await snapshot(); const result = await seed.post();
    expect(result.status).toBe(409); expect(result.body.code).toBe("NO_FEASIBLE_SCHEDULE");
    expect(await snapshot()).toEqual(before);
  });

  it.each(["cancelled", "coach-inactive", "area-inactive", "coach-window-missing", "area-window-missing", "age", "type-program", "paid-interval", "preference", "resource-overlap", "outside-week"] as const)(
    "re-filters %s changes without scheduling writes", async change => {
      const seed = await ready(); expect((await seed.post()).status).toBe(200);
      const second = seed.classes[1]!;
      // Privileged structural mutations simulate post-publication changes, not valid Admin commands.
      if (change === "cancelled") {
        const row = await fixture.asUser(fixture.actor.id, tx => cancelTrainingSession(tx, second.targetId,
          { operationId: operation(), expectedVersion: second.version, confirmed: true, reason: "Synthetic filtering review" }));
        fixture.ownSchedulingRecord("schedule_revisions", row.revisionId);
        row.eventIds.forEach(id => fixture.ownSchedulingRecord("schedule_recipient_events", id));
      } else if (change === "coach-inactive") await fixture.admin.schedulingCoach.update({ where: { id: seed.coach.id }, data: { active: false, version: { increment: 1 } } });
      else if (change === "area-inactive") await fixture.admin.trainingArea.update({ where: { id: seed.area.id }, data: { active: false, version: { increment: 1 } } });
      else if (change === "coach-window-missing") await fixture.admin.schedulingAvailability.deleteMany({ where: { coachId: seed.coach.id } });
      else if (change === "area-window-missing") await fixture.admin.schedulingAvailability.deleteMany({ where: { areaId: seed.area.id } });
      else if (change === "age") {
        const enrollment = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { userId: fixture.alice.id } });
        await fixture.admin.studentProfile.update({ where: { applicationId: enrollment.applicationId }, data: { dateOfBirth: new Date("2000-01-01") } });
      } else if (change === "preference") {
        const saturday = new Date(`${seed.body.weekStart}T01:00:00.000Z`); saturday.setUTCDate(saturday.getUTCDate() + 5);
        await fixture.admin.groupTrainingSession.update({ where: { id: second.targetId }, data: { version: { increment: 1 },
          startsAt: saturday, endsAt: new Date(saturday.getTime() + 90 * 60_000) } });
      } else if (change === "resource-overlap") await fixture.admin.groupTrainingSession.update({ where: { id: second.targetId }, data: {
        version: { increment: 1 }, startsAt: new Date(seed.input.startsAt), endsAt: new Date(Date.parse(seed.input.startsAt) + 90 * 60_000),
      } });
      else if (change === "outside-week") {
        // Manila Monday midnight is Sunday 16:00 UTC; the next week is excluded.
        const nextWeek = new Date(Date.parse(`${seed.body.weekStart}T16:00:00.000Z`) + 6 * 86_400_000);
        await fixture.admin.groupTrainingSession.update({ where: { id: second.targetId }, data: {
          version: { increment: 1 }, startsAt: nextWeek, endsAt: new Date(nextWeek.getTime() + 90 * 60_000),
        } });
      }
      else await fixture.admin.groupTrainingSession.update({ where: { id: second.targetId }, data: {
        version: { increment: 1 }, ...(change === "type-program" ? { studentType: "EXPERIENCED" as const, program: "kyorugi" } : { endsAt: new Date(Math.ceil(seed.aliceGrant.endsAt.getTime() / 60_000) * 60_000 + 60_000) }),
      } });
      const before = await snapshot(); const result = await seed.post();
      expect(result.status).toBe(409); expect(result.body.code).toBe("NO_FEASIBLE_SCHEDULE"); expect(await snapshot()).toEqual(before);
    });

  it("retains an already-complete fixed week", async () => {
    const seed = await ready("published", 2); const before = await snapshot(); const result = await seed.post();
    expect(result.status).toBe(200); expect(result.body.selections).toHaveLength(2);
    expect(result.body.selections.every((row: { fixed: boolean }) => row.fixed)).toBe(true); expect(await snapshot()).toEqual(before);
  });

  it("retains completed past Published assignments as fixed quota without inventing attendance", async () => {
    const seed = await ready("published", 2, { confirmationAt: new Date(Date.now() - 14 * 86_400_000) });
    const pastMonday = new Date(`${monday(new Date().toISOString())}T01:00:00.000Z`);
    pastMonday.setUTCDate(pastMonday.getUTCDate() - 7);
    for (const [index, row] of seed.classes.entries()) {
      const start = new Date(pastMonday.getTime() + index * 2 * 3_600_000);
      await fixture.admin.groupTrainingSession.update({ where: { id: row.targetId }, data: {
        version: { increment: 1 }, startsAt: start, endsAt: new Date(start.getTime() + 90 * 60_000),
      } });
    }
    const before = await snapshot();
    const result = await request(server.app).post("/api/v1/admin/schedule/recommendations").set("Authorization", `Bearer ${seed.bearer}`)
      .send({ studentId: fixture.alice.id, weekStart: monday(pastMonday.toISOString()) });
    expect(result.status).toBe(200); expect(result.body.selections).toHaveLength(2);
    expect(result.body.selections.every((row: { fixed: boolean }) => row.fixed)).toBe(true); expect(await snapshot()).toEqual(before);
  });

  it("refuses to replace an existing Draft reservation with an exact Published recommendation", async () => {
    const seed = await ready(); expect((await seed.post()).status).toBe(200);
    own(await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, { ...seed.input,
      startsAt: new Date(Date.parse(seed.input.startsAt) + 5 * 3_600_000).toISOString(), studentIds: [fixture.alice.id], operationId: operation() })));
    const before = await snapshot(); const result = await seed.post();
    expect(result.status).toBe(409); expect(result.body.code).toBe("NO_FEASIBLE_SCHEDULE"); expect(await snapshot()).toEqual(before);
  });

  it.each(["unverified", "suspended"] as const)("refuses a now-%s Student source", async change => {
    const seed = await ready(); expect((await seed.post()).status).toBe(200);
    await fixture.admin.user.update({ where: { id: fixture.alice.id }, data: change === "unverified" ? { emailVerifiedAt: null } : { status: "SUSPENDED" } });
    const before = await snapshot(); const result = await seed.post();
    expect(result.status).toBe(409); expect(result.body.code).toBe("SCHEDULE_INELIGIBLE"); expect(await snapshot()).toEqual(before);
  });

  it("rejects malformed request identities and unknown preference fields without business writes", async () => {
    const seed = await ready(); const before = await snapshot();
    const bodies = [ { ...seed.body, studentId: "not-a-uuid" }, { ...seed.body, studentIds: [fixture.alice.id, fixture.alice.id] },
      { ...seed.body, targetCount: 3 }, { ...seed.body, weekStart: "2026-02-30" }, { ...seed.body, weights: {} } ];
    for (const body of bodies) {
      const result = await request(server.app).post("/api/v1/admin/schedule/recommendations").set("Authorization", `Bearer ${seed.bearer}`).send(body);
      expect(result.status).toBe(400);
    }
    expect(await snapshot()).toEqual(before);
  });
});
