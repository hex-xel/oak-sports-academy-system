import { createHash, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { paidSchedulingFixture } from "./helpers.js";
import { createTrainingDraft } from "../../src/modules/scheduling/scheduling.service.js";
import type { SchedulingDraftReceipt, SchedulingPublicationReceipt } from "@oak/shared";

const fixture = createSecurityDatabase(); let runtime: AppRuntime;
function operation() { const id = randomUUID(); fixture.ownSchedulingRecord("scheduling_operations", id); return id; }
function own(row: SchedulingDraftReceipt | SchedulingPublicationReceipt) {
  fixture.ownSchedulingRecord("group_training_sessions", row.targetId); fixture.ownSchedulingRecord("schedule_revisions", row.revisionId);
  row.assignmentIds.forEach(id => fixture.ownSchedulingRecord("session_assignments", id));
  if (row.status === "Published") row.eventIds.forEach(id => fixture.ownSchedulingRecord("schedule_recipient_events", id));
}
async function token(userId: string) { return (await createSession(userId, {}, fixture.runtime)).sessionToken; }
const base = "/api/v1/admin/schedule";

describe("actual mounted scheduling HTTP handlers", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => { await fixture.reset(); runtime = createApp(); });
  afterEach(() => runtime.close());
  afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("filters unavailable Students before page limits and keeps the all-match diagnostic explicit", async () => {
    const seed = await paidSchedulingFixture(fixture, 3);
    const saved = await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, { ...seed.input, operationId: operation(), studentIds: [] })); own(saved);
    const blocked = [...seed.studentIds].sort()[0]!;
    await fixture.admin.user.update({ where: { id: blocked }, data: { status: "SUSPENDED" } });
    const bearer = await token(fixture.actor.id);
    const path = `${base}/eligible-students?sessionId=${saved.targetId}&limit=1`;
    const first = await request(runtime.app).get(`${path}&eligibleOnly=true`).set("Authorization", `Bearer ${bearer}`);
    expect(first.status).toBe(200); expect(first.headers["cache-control"]).toBe("no-store");
    expect(first.body.items).toHaveLength(1); expect(first.body.items[0]).toMatchObject({ eligible: true, reason: null });
    expect(first.body.items[0].studentId).not.toBe(blocked); expect(first.body.nextCursor).not.toBeNull();
    const second = await request(runtime.app).get(`${path}&eligibleOnly=true&cursor=${first.body.nextCursor}`).set("Authorization", `Bearer ${bearer}`);
    expect(second.status).toBe(200); expect(second.body.items).toHaveLength(1); expect(second.body.items[0].eligible).toBe(true);
    expect(second.body.nextCursor).toBeNull(); expect(second.body.items[0].studentId).not.toBe(first.body.items[0].studentId);
    const all = await request(runtime.app).get(`${path}&eligibleOnly=false`).set("Authorization", `Bearer ${bearer}`);
    expect(all.status).toBe(200); expect(all.body.items[0]).toMatchObject({ studentId: blocked, eligible: false, reason: "PAID_VALIDITY" });
    expect((await request(runtime.app).get(`${path}&eligibleOnly=maybe`).set("Authorization", `Bearer ${bearer}`)).status).toBe(400);
    expect((await request(runtime.app).get(`${path}&eligibleOnly=true`).set("Authorization", `Bearer ${await token(blocked === fixture.alice.id ? fixture.bob.id : fixture.alice.id)}`)).status).toBe(403);
  });

  it("consolidates bounded Admin workspace panels behind one authenticated read", async () => {
    const seed = await paidSchedulingFixture(fixture); const admin = await token(fixture.actor.id);
    const date = new Date(seed.session.startsAt.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
    const path = `${base}/workspace?from=${date}&to=${date}&limit=20`;
    const response = await request(runtime.app).get(path).set("Authorization", `Bearer ${admin}`);
    expect(response.status).toBe(200); expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body).toHaveProperty("sessions.items"); expect(response.body).toHaveProperty("coaches.items");
    expect(response.body).toHaveProperty("areas.items"); expect(response.body).toHaveProperty("windows.items");
    expect(Array.isArray(response.body.bands)).toBe(true);
    expect(response.body.eliteSchedulingAvailable).toBe(true);
    const student = await token(fixture.alice.id);
    expect((await request(runtime.app).get(path).set("Authorization", `Bearer ${student}`)).status).toBe(403);
    expect((await request(runtime.app).get(`${path}&studentId=${fixture.bob.id}`).set("Authorization", `Bearer ${admin}`)).status).toBe(400);
  });

  it("publishes a custom duration and enforces its actual resource end", async () => {
    const seed = await paidSchedulingFixture(fixture); const admin = await token(fixture.actor.id);
    const end = new Date(seed.session.startsAt.getTime() + 120 * 60_000).toISOString();
    const created = await request(runtime.app).post(`${base}/sessions`).set("Authorization", `Bearer ${admin}`)
      .send({ ...seed.input, operationId: operation(), endsAt: end });
    expect(created.status).toBe(200); own(created.body);
    const id = created.body.targetId as string;
    const published = await request(runtime.app).post(`${base}/sessions/${id}/publish`).set("Authorization", `Bearer ${admin}`)
      .send({ operationId: operation(), expectedVersion: 1, confirmed: true });
    expect(published.status).toBe(200); own(published.body);
    expect(await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id } })).toMatchObject({ endsAt: new Date(end), state: "PUBLISHED" });
    const overlap = await request(runtime.app).post(`${base}/sessions`).set("Authorization", `Bearer ${admin}`)
      .send({ ...seed.input, operationId: operation(), studentIds: [], startsAt: new Date(seed.session.startsAt.getTime() + 100 * 60_000).toISOString() });
    expect(overlap.status).toBe(409);
    expect(await fixture.admin.packageEntitlement.findUnique({ where: { id: seed.aliceGrant.id } })).toEqual(seed.aliceGrant);
  });

  it("denies unauthenticated and Student access before any scheduling effects", async () => {
    const seed = await paidSchedulingFixture(fixture); const student = await token(fixture.alice.id);
    expect((await request(runtime.app).post(`${base}/sessions`).send({ ...seed.input, operationId: operation() })).status).toBe(401);
    expect((await request(runtime.app).post(`${base}/sessions`).set("Authorization", `Bearer ${student}`).send({ ...seed.input, operationId: operation() })).status).toBe(403);
    expect((await request(runtime.app).get(`${base}/eligible-students?sessionId=${seed.session.id}`).set("Authorization", `Bearer ${student}`)).status).toBe(403);
    expect(await fixture.admin.groupTrainingSession.count({ where: { state: "DRAFT" } })).toBe(0);
    expect(await fixture.admin.auditLog.count({ where: { action: "SCHEDULE_DRAFT_SAVED" } })).toBe(0);
  });

  it("commits a strict Draft then publishes with no-store, own events and immutable replay", async () => {
    const seed = await paidSchedulingFixture(fixture); const admin = await token(fixture.actor.id);
    const input = { ...seed.input, operationId: operation() };
    const created = await request(runtime.app).post(`${base}/sessions`).set("Authorization", `Bearer ${admin}`).send(input);
    expect(created.status).toBe(200); own(created.body);
    expect(created.headers["cache-control"]).toBe("no-store");
    const id = created.body.targetId as string;
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id } })).state).toBe("DRAFT");
    const candidates = await request(runtime.app).get(`${base}/eligible-students?sessionId=${id}&limit=1`).set("Authorization", `Bearer ${admin}`);
    expect(candidates.status).toBe(200); expect(candidates.body.items).toHaveLength(1); expect(candidates.body.nextCursor).not.toBeNull();
    const publish = { operationId: operation(), expectedVersion: 1, confirmed: true };
    const done = await request(runtime.app).post(`${base}/sessions/${id}/publish`).set("Authorization", `Bearer ${admin}`).send(publish);
    expect(done.status).toBe(200); own(done.body); expect(done.body.status).toBe("Published");
    expect(await fixture.admin.scheduleRecipientEvent.count({ where: { sessionId: id } })).toBe(3);
    const replay = await request(runtime.app).post(`${base}/sessions/${id}/publish`).set("Authorization", `Bearer ${admin}`).send(publish);
    expect(replay.status).toBe(200); expect(replay.body).toEqual(done.body);
    expect((await request(runtime.app).post(`${base}/sessions/${id}/publish`).set("Authorization", `Bearer ${admin}`).send({ ...publish, operationId: operation() })).status).toBe(409);
    expect(await fixture.admin.packageEntitlement.findUnique({ where: { id: seed.aliceGrant.id } })).toEqual(seed.aliceGrant);
    await fixture.admin.schedulingCoach.update({ where: { id: seed.coach.id }, data: { displayName: "Synthetic Current Name", version: 2 } });
    const history = await request(runtime.app).get(`${base}/sessions/${id}`).set("Authorization", `Bearer ${admin}`);
    expect(history.body.coachName).toBe(seed.coach.displayName);
    expect(history.body.coach.displayName).toBe("Synthetic Current Name");
  });

  it("rejects forged fields, foreign IDs, overlarge bodies and unbounded query fields safely", async () => {
    const seed = await paidSchedulingFixture(fixture); const admin = await token(fixture.actor.id);
    for (const patch of [{ role: "ADMIN" }, { state: "PUBLISHED" }, { age: 8 }, { usedSessions: 0 }, { ownerId: fixture.bob.id },
      { studentIds: [fixture.alice.id, fixture.alice.id.toUpperCase()] }]) {
      const response = await request(runtime.app).post(`${base}/sessions`).set("Authorization", `Bearer ${admin}`).send({ ...seed.input, operationId: operation(), ...patch });
      expect(response.status).toBe(400); expect(response.body.code).toBe("VALIDATION_ERROR");
      expect(JSON.stringify(response.body)).not.toMatch(/Prisma|SQLSTATE|stack|passwordHash/);
    }
    expect((await request(runtime.app).patch(`${base}/sessions/${randomUUID()}`).set("Authorization", `Bearer ${admin}`).send({ ...seed.input, operationId: operation(), expectedVersion: 1 })).status).toBe(403);
    expect((await request(runtime.app).post(`${base}/sessions?studentId=${fixture.alice.id}`).set("Authorization", `Bearer ${admin}`).send({ ...seed.input, operationId: operation() })).status).toBe(400);
    expect((await request(runtime.app).get(`${base}/eligible-students?sessionId=${seed.session.id}&limit=51`).set("Authorization", `Bearer ${admin}`)).status).toBe(400);
    expect((await request(runtime.app).post(`${base}/sessions`).set("Authorization", `Bearer ${admin}`).send({ ...seed.input, operationId: operation(), padding: "x".repeat(12_000) })).status).toBe(413);
    expect(await fixture.admin.groupTrainingSession.count({ where: { state: "DRAFT" } })).toBe(0);
  });

  it("rolls a rejected publication back and returns a safe conflict for stale roster edits", async () => {
    const seed = await paidSchedulingFixture(fixture, 2); const admin = await token(fixture.actor.id);
    const draft = await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, { ...seed.input, operationId: operation() })); own(draft);
    const path = `${base}/sessions/${draft.targetId}`;
    const response = await request(runtime.app).post(`${path}/publish`).set("Authorization", `Bearer ${admin}`).send({ operationId: operation(), expectedVersion: 1, confirmed: true });
    expect(response.status).toBe(409); expect(response.body.code).toBe("SCHEDULE_INELIGIBLE");
    expect(await fixture.admin.scheduleRecipientEvent.count({ where: { sessionId: draft.targetId } })).toBe(0);
    const edit = await request(runtime.app).patch(path).set("Authorization", `Bearer ${admin}`).send({ ...seed.input, operationId: operation(), expectedVersion: 1, studentIds: [] });
    expect(edit.status).toBe(200); own(edit.body);
    const stale = await request(runtime.app).patch(path).set("Authorization", `Bearer ${admin}`).send({ ...seed.input, operationId: operation(), expectedVersion: 1 });
    expect(stale.status).toBe(409); expect(stale.body.code).toBe("SCHEDULE_CONFLICT");
  });

  it("does not renew background or failed requests, but renews explicit successful refresh", async () => {
    const seed = await paidSchedulingFixture(fixture, 2); const bearer = await token(fixture.actor.id);
    const draft = await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, { ...seed.input, operationId: operation() })); own(draft);
    await fixture.admin.$executeRaw`UPDATE public.sessions SET
      "createdAt"=(statement_timestamp() AT TIME ZONE 'UTC')-INTERVAL '2 minutes',
      "lastActivityAt"=(statement_timestamp() AT TIME ZONE 'UTC')-INTERVAL '1 minute',
      "idleExpiresAt"=(statement_timestamp() AT TIME ZONE 'UTC')+INTERVAL '5 minutes'
      WHERE "userId"=${fixture.actor.id}::uuid`;
    const sessions = () => fixture.admin.session.findMany({ where: { userId: fixture.actor.id }, orderBy: { id: "asc" } });
    const before = await sessions(); const url = `${base}/eligible-students?sessionId=${draft.targetId}`;
    expect((await request(runtime.app).get(url).set("Authorization", `Bearer ${bearer}`)).status).toBe(200);
    expect(await sessions()).toEqual(before);
    expect((await request(runtime.app).get(`${url}&activity=interactive&studentId=${fixture.alice.id}`).set("Authorization", `Bearer ${bearer}`)).status).toBe(400);
    expect(await sessions()).toEqual(before);
    expect((await request(runtime.app).post(`${base}/sessions/${draft.targetId}/publish`).set("Authorization", `Bearer ${bearer}`).send({ operationId: operation(), expectedVersion: 1, confirmed: true })).status).toBe(409);
    expect(await sessions()).toEqual(before);
    expect((await request(runtime.app).get(`${url}&activity=interactive`).set("Authorization", `Bearer ${bearer}`)).status).toBe(200);
    const bearerHash = createHash("sha256").update(bearer).digest("hex");
    for (const row of await sessions()) {
      const old = before.find(previous => previous.id === row.id)!;
      if (row.tokenHash === bearerHash) expect(row.lastActivityAt > old.lastActivityAt).toBe(true);
      else expect(row).toEqual(old);
    }
  });

  it("uses the recorded profile name when the account display name is absent", async () => {
    const seed = await paidSchedulingFixture(fixture, 2); const bearer = await token(fixture.actor.id);
    await fixture.admin.user.update({ where: { id: fixture.alice.id }, data: { displayName: null } });
    const draft = await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, { ...seed.input, operationId: operation() })); own(draft);
    const response = await request(runtime.app).get(`${base}/eligible-students?sessionId=${draft.targetId}`).set("Authorization", `Bearer ${bearer}`);
    expect(response.status).toBe(200);
    expect(response.body.items.find((row: { studentId: string }) => row.studentId === fixture.alice.id)?.studentName).toBe("Synthetic Fixture");
    // Profile matching must happen before LIMIT, not on the visible client page.
    await fixture.admin.user.update({ where: { id: fixture.bob.id }, data: { displayName: "DEMO Other" } });
    const search = `${base}/eligible-students?sessionId=${draft.targetId}&limit=1&search=${encodeURIComponent("  sYnThEtIc FiXtUrE  ")}`;
    const first = await request(runtime.app).get(search).set("Authorization", `Bearer ${bearer}`);
    expect(first.status).toBe(200); expect(first.body.items).toHaveLength(1);
    expect(first.body.nextCursor).not.toBeNull();
    const second = await request(runtime.app).get(`${search}&cursor=${first.body.nextCursor}`).set("Authorization", `Bearer ${bearer}`);
    expect(second.status).toBe(200); expect(second.body.items).toHaveLength(1); expect(second.body.nextCursor).toBeNull();
    expect(new Set([first.body.items[0].studentId, second.body.items[0].studentId])).toEqual(new Set([fixture.alice.id, fixture.bob.id]));
    const demo = await request(runtime.app).get(`${base}/eligible-students?sessionId=${draft.targetId}&search=demo`).set("Authorization", `Bearer ${bearer}`);
    expect(demo.status).toBe(200); expect(demo.body.items.map((row: { studentId: string }) => row.studentId)).toEqual([fixture.bob.id]);
    const literal = await request(runtime.app).get(`${base}/eligible-students?sessionId=${draft.targetId}&search=%25`).set("Authorization", `Bearer ${bearer}`);
    expect(literal.status).toBe(200); expect(literal.body.items).toEqual([]);
  });

  it("guards scheduling routes mounted in the default application", async () => {
    const productionShape = createApp();
    try { expect((await request(productionShape.app).post(`${base}/sessions`).send({})).status).toBe(401); }
    finally { productionShape.close(); }
  });

  it("returns bounded curated Admin reads and reconciles only the operation's actor", async () => {
    const seed = await paidSchedulingFixture(fixture, 3); const bearer = await token(fixture.actor.id);
    const input = { ...seed.input, operationId: operation() };
    const draft = await fixture.asUser(fixture.actor.id, tx => createTrainingDraft(tx, input)); own(draft);
    const date = new Date(seed.session.startsAt.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
    const list = await request(runtime.app).get(`${base}/sessions?from=${date}&to=${date}&state=DRAFT&limit=1`).set("Authorization", `Bearer ${bearer}`);
    expect(list.status).toBe(200); expect(list.body.items).toHaveLength(1); expect(list.body.items[0].id).toBe(draft.targetId);
    const detail = await request(runtime.app).get(`${base}/sessions/${draft.targetId}`).set("Authorization", `Bearer ${bearer}`);
    expect(detail.status).toBe(200); expect(detail.body.timezone).toBe("Asia/Manila"); expect(detail.body.roster).toHaveLength(3);
    expect(JSON.stringify(detail.body)).not.toMatch(/dateOfBirth|eligibilitySnapshot|payloadHash|passwordHash|mobile|guardian/);
    const original = await request(runtime.app).get(`${base}/operations/${input.operationId}`).set("Authorization", `Bearer ${bearer}`);
    expect(original.status).toBe(200); expect(original.body).toEqual({ found: true, receipt: draft });
    expect((await request(runtime.app).get(`${base}/operations/${randomUUID()}`).set("Authorization", `Bearer ${bearer}`)).body).toEqual({ found: false });
    await fixture.admin.user.update({ where: { id: fixture.bob.id }, data: { role: "ADMIN" } });
    const other = await token(fixture.bob.id);
    expect((await request(runtime.app).get(`${base}/operations/${input.operationId}`).set("Authorization", `Bearer ${other}`)).status).toBe(403);
    expect((await request(runtime.app).get(`${base}/sessions?from=${date}&to=${date}&studentId=${fixture.alice.id}`).set("Authorization", `Bearer ${bearer}`)).status).toBe(400);
  });

  it("exposes explicit configuration routes without seeding on reads", async () => {
    const bearer = await token(fixture.actor.id);
    const initial = await request(runtime.app).get(`${base}/config?kind=bands`).set("Authorization", `Bearer ${bearer}`);
    expect(initial.body.items).toEqual([]); expect(await fixture.admin.schedulingAgeBand.count()).toBe(0);
    const initialized = await request(runtime.app).post(`${base}/config/initialize`).set("Authorization", `Bearer ${bearer}`).send({ operationId: operation() });
    expect(initialized.status).toBe(200);
    for (const row of initialized.body.bands as Array<{ id: string }>) fixture.ownSchedulingRecord("scheduling_age_bands", row.id);
    const input = { operationId: operation(), displayName: "Synthetic UI Coach" };
    const created = await request(runtime.app).post(`${base}/coaches`).set("Authorization", `Bearer ${bearer}`).send(input);
    expect(created.status).toBe(200); fixture.ownSchedulingRecord("scheduling_coaches", created.body.record.id);
    const original = await request(runtime.app).get(`${base}/operations/${input.operationId}`).set("Authorization", `Bearer ${bearer}`);
    expect(original.body.receipt).toEqual(created.body);
    const update = await request(runtime.app).patch(`${base}/coaches/${created.body.record.id}`).set("Authorization", `Bearer ${bearer}`).send({ operationId: operation(), expectedVersion: 1, displayName: "Synthetic renamed", active: false });
    expect(update.status).toBe(200); expect(update.body.record.version).toBe(2);
    const page = await request(runtime.app).get(`${base}/config?kind=coach&active=false`).set("Authorization", `Bearer ${bearer}`);
    expect(page.status).toBe(200); expect(page.body.items).toHaveLength(1);
    expect((await request(runtime.app).get(`${base}/config?kind=coach&userId=foreign`).set("Authorization", `Bearer ${bearer}`)).status).toBe(400);
  });
});
