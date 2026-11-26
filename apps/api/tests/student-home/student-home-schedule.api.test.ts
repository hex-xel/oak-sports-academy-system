import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createTrainingDraft, publishTrainingSession } from "../../src/modules/scheduling/scheduling.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { paidSchedulingFixture } from "../scheduling/helpers.js";
import type { SchedulingDraftReceipt, SchedulingPublicationReceipt } from "@oak/shared";

const fixture = createSecurityDatabase(); let server: AppRuntime;
const token = async (id: string) => (await createSession(id, {}, fixture.runtime)).sessionToken;
function operation() { const id = randomUUID(); fixture.ownSchedulingRecord("scheduling_operations", id); return id; }
function own(value: SchedulingDraftReceipt | SchedulingPublicationReceipt) {
  fixture.ownSchedulingRecord("group_training_sessions", value.targetId); fixture.ownSchedulingRecord("schedule_revisions", value.revisionId);
  value.assignmentIds.forEach(id => fixture.ownSchedulingRecord("session_assignments", id));
  if (value.status === "Published") value.eventIds.forEach(id => fixture.ownSchedulingRecord("schedule_recipient_events", id));
  return value;
}
async function setup() {
  const seed = await paidSchedulingFixture(fixture);
  const starts = new Date(seed.session.startsAt); starts.setUTCDate(starts.getUTCDate() + 1);
  while ([0, 6].includes(starts.getUTCDay())) starts.setUTCDate(starts.getUTCDate() + 1);
  const draft = own(await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, { ...seed.input, startsAt: starts.toISOString(), operationId: operation() })));
  return { ...seed, draft, starts, date: new Date(starts.getTime() + 8 * 3_600_000).toISOString().slice(0, 10), bearer: await token(fixture.alice.id) };
}
async function publish(seed: Awaited<ReturnType<typeof setup>>) {
  return own(await fixture.asUser(fixture.actor.id, tx => publishTrainingSession(tx, seed.draft.targetId, { operationId: operation(), expectedVersion: 1, confirmed: true })));
}
describe("own Student schedule/feed and real Home next session", () => {
  beforeAll(() => fixture.connect()); beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server.close()); afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("reports not-enrolled as an empty successful read without creating offers or schedules", async () => {
    const bearer = await token(fixture.alice.id);
    const response = await request(server.app).get("/api/v1/student/schedule?from=2026-11-01&to=2026-11-30").set("Authorization", `Bearer ${bearer}`);
    expect(response.status).toBe(200); expect(response.body).toMatchObject({ studentId: fixture.alice.id, availability: "not-enrolled", items: [], nextCursor: null });
    expect(await fixture.admin.trainingOffer.count()).toBe(0); expect(await fixture.admin.groupTrainingSession.count()).toBe(0);
  });

  it("paginates own classes by start/id and keeps the independent change cursor ordered", async () => {
    const seed = await setup(); await publish(seed);
    const later = new Date(seed.starts); later.setUTCDate(later.getUTCDate() + 1);
    while ([0, 6].includes(later.getUTCDay())) later.setUTCDate(later.getUTCDate() + 1);
    const second = own(await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, { ...seed.input, startsAt: later.toISOString(), operationId: operation() })));
    own(await fixture.asUser(fixture.actor.id, tx => publishTrainingSession(tx, second.targetId, { operationId: operation(), expectedVersion: 1, confirmed: true })));
    const end = new Date(later.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
    const url = `/api/v1/student/schedule?from=${seed.date}&to=${end}&limit=1`;
    const first = await request(server.app).get(url).set("Authorization", `Bearer ${seed.bearer}`);
    expect(first.status).toBe(200); expect(first.body.items[0].id).toBe(seed.draft.targetId);
    const next = await request(server.app).get(`${url}&cursor=${first.body.nextCursor}`).set("Authorization", `Bearer ${seed.bearer}`);
    expect(next.body.items.map((row: { id: string }) => row.id)).toEqual([second.targetId]); expect(next.body.nextCursor).toBeNull();
    const feed = await request(server.app).get("/api/v1/student/schedule/changes?limit=1").set("Authorization", `Bearer ${seed.bearer}`);
    expect(feed.body.items[0].sessionId).toBe(second.targetId);
    const older = await request(server.app).get(`/api/v1/student/schedule/changes?limit=1&cursor=${feed.body.nextCursor}`).set("Authorization", `Bearer ${seed.bearer}`);
    expect(older.body.items[0].sessionId).toBe(seed.draft.targetId);
  });

  it("hides Drafts, then projects only own published calendar/events and matching Home next", async () => {
    const seed = await setup(); const path = `/api/v1/student/schedule?from=${seed.date}&to=${seed.date}`;
    const get = (url: string) => request(server.app).get(url).set("Authorization", `Bearer ${seed.bearer}`);
    expect((await get(path)).body).toMatchObject({ availability: "no-assignments", items: [] });
    expect((await get("/api/v1/student/home")).body.nextSession).toEqual({ availability: "not-recorded", value: null });
    await publish(seed); const page = await get(path);
    expect(page.status).toBe(200); expect(page.body.items).toHaveLength(1); expect(page.headers["cache-control"]).toBe("no-store");
    const item = page.body.items[0]; expect(item).toMatchObject({ id: seed.draft.targetId, status: "Published", timezone: "Asia/Manila", startsAt: seed.starts.toISOString() });
    const home = await get("/api/v1/student/home"); expect(home.body.nextSession).toEqual({ availability: "recorded", value: item });
    const feed = await get("/api/v1/student/schedule/changes?limit=50"); expect(feed.status).toBe(200);
    expect(feed.body.items.find((row: { sessionId: string }) => row.sessionId === item.id)).toMatchObject({ kind: "Assigned", before: null, after: item });
    for (const response of [page, home, feed]) expect(JSON.stringify(response.body)).not.toMatch(new RegExp(`${fixture.bob.id}|${fixture.actor.id}|eligibilitySnapshot|entitlementId|passwordHash|roster|payloadHash`));
    expect(home.body.moduleProgress).toEqual({ availability: "not-supported", value: null });
  });

  it("rejects target identities, unbounded ranges, Admin and foreign cursors", async () => {
    const seed = await setup(); await publish(seed);
    const path = `/api/v1/student/schedule?from=${seed.date}&to=${seed.date}`;
    expect((await request(server.app).get(path)).status).toBe(401);
    const admin = await token(fixture.actor.id);
    expect((await request(server.app).get(path).set("Authorization", `Bearer ${admin}`)).status).toBe(403);
    for (const url of [`${path}&userId=${fixture.bob.id}`, `/api/v1/student/schedule?from=2026-01-01&to=2026-12-31`, "/api/v1/student/schedule/changes?limit=51"]) {
      expect((await request(server.app).get(url).set("Authorization", `Bearer ${seed.bearer}`)).status).toBe(400);
    }
    const foreign = await fixture.admin.sessionAssignment.findFirstOrThrow({ where: { studentId: fixture.bob.id, sessionId: seed.draft.targetId } });
    expect((await request(server.app).get(`${path}&cursor=${foreign.id}`).set("Authorization", `Bearer ${seed.bearer}`)).status).toBe(409);
    const event = await fixture.admin.scheduleRecipientEvent.findFirstOrThrow({ where: { recipientId: fixture.bob.id } });
    expect((await request(server.app).get(`/api/v1/student/schedule/changes?cursor=${event.id}`).set("Authorization", `Bearer ${seed.bearer}`)).status).toBe(409);
  });

  it("does not turn cancelled classes into Home next", async () => {
    const seed = await setup(); await publish(seed);
    // Privileged structural fixture: operational change/cancel workflows remain T017.
    await fixture.admin.groupTrainingSession.update({ where: { id: seed.draft.targetId }, data: { state: "CANCELLED", version: 3, cancelledAt: new Date(), cancellationReason: "Synthetic cancellation" } });
    const home = await request(server.app).get("/api/v1/student/home").set("Authorization", `Bearer ${seed.bearer}`);
    expect(home.status).toBe(200); expect(home.body.nextSession).toEqual({ availability: "not-recorded", value: null });
    const page = await request(server.app).get(`/api/v1/student/schedule?from=${seed.date}&to=${seed.date}`).set("Authorization", `Bearer ${seed.bearer}`);
    expect(page.body.items[0]).toMatchObject({ status: "Cancelled", cancellationReason: "Synthetic cancellation" });
  });

  it("excludes an ongoing Published class from Home next", async () => {
    const seed = await setup(); await publish(seed);
    const begins = new Date(Date.now() - 60_000);
    await fixture.admin.groupTrainingSession.update({ where: { id: seed.draft.targetId }, data: {
      startsAt: begins, endsAt: new Date(begins.getTime() + 90 * 60_000), version: 3,
    } });
    const home = await request(server.app).get("/api/v1/student/home").set("Authorization", `Bearer ${seed.bearer}`);
    expect(home.status).toBe(200); expect(home.body.nextSession).toEqual({ availability: "not-recorded", value: null });
  });

  it("returns both nonoverlapping classes on one Manila day and selects the earliest for Home", async () => {
    const seed = await setup(); await publish(seed);
    const later = new Date(seed.starts.getTime() + 2 * 3_600_000);
    const second = own(await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, { ...seed.input, startsAt: later.toISOString(), operationId: operation() })));
    own(await fixture.asUser(fixture.actor.id, tx => publishTrainingSession(tx, second.targetId, { operationId: operation(), expectedVersion: 1, confirmed: true })));
    const get = (url: string) => request(server.app).get(url).set("Authorization", `Bearer ${seed.bearer}`);
    const calendar = await get(`/api/v1/student/schedule?from=${seed.date}&to=${seed.date}`);
    expect(calendar.status).toBe(200); expect(calendar.body.items.map((row: { id: string }) => row.id)).toEqual([seed.draft.targetId, second.targetId]);
    const home = await get("/api/v1/student/home"); expect(home.status).toBe(200);
    expect(home.body.nextSession).toEqual({ availability: "recorded", value: calendar.body.items[0] });
    const feed = await get("/api/v1/student/schedule/changes?limit=50"); expect(feed.status).toBe(200);
    expect(feed.body.items.filter((row: { sessionId: string }) => [seed.draft.targetId, second.targetId].includes(row.sessionId))).toHaveLength(2);
  });

  it("includes an exact Manila midnight start only in its own date range", async () => {
    const seed = await setup(); await publish(seed);
    // Read-boundary fixture only: publication eligibility and operational changes are tested separately.
    const midnight = new Date(`${seed.date}T00:00:00+08:00`);
    await fixture.admin.groupTrainingSession.update({ where: { id: seed.draft.targetId }, data: {
      startsAt: midnight, endsAt: new Date(midnight.getTime() + 90 * 60_000), version: 3,
    } });
    const previousDate = new Date(Date.parse(`${seed.date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const get = (date: string) => request(server.app).get(`/api/v1/student/schedule?from=${date}&to=${date}`).set("Authorization", `Bearer ${seed.bearer}`);
    const before = await get(previousDate); const exact = await get(seed.date);
    expect(before.status).toBe(200); expect(exact.status).toBe(200);
    expect(before.body.items.some((row: { id: string }) => row.id === seed.draft.targetId)).toBe(false);
    expect(exact.body.items.find((row: { id: string }) => row.id === seed.draft.targetId)?.startsAt).toBe(midnight.toISOString());
  });

  it.each(["/api/v1/student/schedule?from=2026-11-01&to=2026-11-30", "/api/v1/student/schedule/changes?limit=20"])(
    "renews only a successful explicit own refresh for %s", async path => {
      const bearer = await token(fixture.alice.id);
      // Keep simulated activity after creation, satisfying sessions_idle_bounds (20261105090200).
      await fixture.admin.$executeRaw`UPDATE public.sessions SET
        "createdAt" = (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '2 minutes',
        "lastActivityAt" = (statement_timestamp() AT TIME ZONE 'UTC') - INTERVAL '1 minute',
        "idleExpiresAt" = (statement_timestamp() AT TIME ZONE 'UTC') + INTERVAL '5 minutes'
        WHERE "userId" = ${fixture.alice.id}::uuid`;
      const sessions = () => fixture.admin.session.findMany({ where: { userId: fixture.alice.id }, orderBy: { id: "asc" } });
      const before = await sessions();
      const get = (url: string) => request(server.app).get(url).set("Authorization", `Bearer ${bearer}`);
      expect((await get(path)).status).toBe(200); expect(await sessions()).toEqual(before);
      expect((await get(`${path}&activity=interactive&userId=${fixture.bob.id}`)).status).toBe(400); expect(await sessions()).toEqual(before);
      expect((await get(`${path}&activity=interactive`)).status).toBe(200);
      expect((await sessions()).some(row => before.some(old => old.id === row.id && row.lastActivityAt > old.lastActivityAt))).toBe(true);
    },
  );
});
