import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SchedulingDraftReceipt, SchedulingPublicationReceipt, SchedulingChangeReceipt } from "@oak/shared";
import { createApp, type AppRuntime } from "../../src/app.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { paidSchedulingFixture } from "./helpers.js";
const fixture = createSecurityDatabase(); let runtime: AppRuntime;
const base = "/api/v1/admin/schedule";
function operation() { const id = randomUUID(); fixture.ownSchedulingRecord("scheduling_operations", id); return id; }
function own(row: SchedulingDraftReceipt | SchedulingPublicationReceipt | SchedulingChangeReceipt) {
  fixture.ownSchedulingRecord("group_training_sessions", row.targetId); fixture.ownSchedulingRecord("schedule_revisions", row.revisionId);
  row.assignmentIds.forEach(id => fixture.ownSchedulingRecord("session_assignments", id));
  if ("eventIds" in row) row.eventIds.forEach(id => fixture.ownSchedulingRecord("schedule_recipient_events", id));
  if ("releasedAssignmentIds" in row) row.releasedAssignmentIds.forEach(id => fixture.ownSchedulingRecord("session_assignments", id));
}
async function token(userId: string) { return (await createSession(userId, {}, fixture.runtime)).sessionToken; }
describe("mounted reviewed change/cancel HTTP workflows", () => {
  beforeAll(() => fixture.connect()); beforeEach(async () => { await fixture.reset(); runtime = createApp(); });
  afterEach(() => runtime.close()); afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });
  it("previews Published candidates and commits reviewed revision/replay/cancellation through actual routes", async () => {
    const seed = await paidSchedulingFixture(fixture); const bearer = await token(fixture.actor.id);
    const post = (path: string, body: object) => request(runtime.app).post(`${base}/${path}`).set("Authorization", `Bearer ${bearer}`).send(body);
    const created = await post("sessions", { ...seed.input, operationId: operation() }); expect(created.status).toBe(200); own(created.body);
    const published = await post(`sessions/${created.body.targetId}/publish`, { operationId: operation(), expectedVersion: 1, confirmed: true }); expect(published.status).toBe(200); own(published.body);
    const preview = await request(runtime.app).get(`${base}/eligible-students?sessionId=${created.body.targetId}`).set("Authorization", `Bearer ${bearer}`);
    expect(preview.status).toBe(200); expect(preview.body.items.length).toBeGreaterThanOrEqual(3);
    const input = { ...seed.input, startsAt: new Date(Date.parse(seed.input.startsAt) + 2 * 3_600_000).toISOString(), operationId: operation(), expectedVersion: 2, confirmed: true, reason: "Synthetic revised time" };
    const patch = () => request(runtime.app).patch(`${base}/sessions/${created.body.targetId}`).set("Authorization", `Bearer ${bearer}`).send(input);
    const changed = await patch(); expect(changed.status).toBe(200); own(changed.body); expect(changed.body).toMatchObject({ status: "Published", version: 3 }); expect((await patch()).body).toEqual(changed.body);
    const cancelled = await post(`sessions/${created.body.targetId}/cancel`, { operationId: operation(), expectedVersion: 3, confirmed: true, reason: "Synthetic cancellation" }); expect(cancelled.status).toBe(200); own(cancelled.body); expect(cancelled.body).toMatchObject({ status: "Cancelled", version: 4 });
    const student = await token(fixture.alice.id);
    const home = await request(runtime.app).get("/api/v1/student/home").set("Authorization", `Bearer ${student}`); expect(home.status).toBe(200); expect(home.body.nextSession.availability).toBe("not-recorded");
    const feed = await request(runtime.app).get("/api/v1/student/schedule/changes").set("Authorization", `Bearer ${student}`); expect(feed.status).toBe(200);
    expect(feed.body.items.some((row: { kind: string; revisionId: string }) => row.kind === "Changed" && row.revisionId === changed.body.revisionId)).toBe(true);
    expect(feed.body.items.some((row: { kind: string; revisionId: string }) => row.kind === "Cancelled" && row.revisionId === cancelled.body.revisionId)).toBe(true);
    expect(JSON.stringify(feed.body)).not.toMatch(new RegExp(`${fixture.bob.id}|${fixture.actor.id}|studentIds|eligibilitySnapshot|entitlementId|requestHash|roster`));
    const foreign = await fixture.admin.scheduleRecipientEvent.findFirstOrThrow({ where: { recipientId: fixture.bob.id } });
    const denied = await request(runtime.app).get(`/api/v1/student/schedule/changes?cursor=${foreign.id}`).set("Authorization", `Bearer ${student}`);
    expect(denied.status).toBe(409); expect(denied.body.code).toBe("SCHEDULE_CONFLICT");
    const stale = await request(runtime.app).patch(`${base}/sessions/${created.body.targetId}`).set("Authorization", `Bearer ${bearer}`).send({ ...input, operationId: operation() });
    expect(stale.status).toBe(409); expect(stale.body.code).toBe("SCHEDULE_CONFLICT");
  });
  it("refuses unauthenticated/Student actions and incomplete confirmation without changing a saved Draft", async () => {
    const seed = await paidSchedulingFixture(fixture); const bearer = await token(fixture.actor.id); const student = await token(fixture.alice.id);
    const created = await request(runtime.app).post(`${base}/sessions`).set("Authorization", `Bearer ${bearer}`).send({ ...seed.input, operationId: operation() }); expect(created.status).toBe(200); own(created.body);
    const input = { operationId: operation(), expectedVersion: 1, confirmed: true, reason: "Synthetic" }; const path = `${base}/sessions/${created.body.targetId}/cancel`;
    expect((await request(runtime.app).post(path).send(input)).status).toBe(401);
    expect((await request(runtime.app).post(path).set("Authorization", `Bearer ${student}`).send(input)).status).toBe(403);
    expect((await request(runtime.app).post(path).set("Authorization", `Bearer ${bearer}`).send({ ...input, reason: " " })).status).toBe(400);
    expect((await request(runtime.app).patch(`${base}/sessions/${created.body.targetId}`).set("Authorization", `Bearer ${bearer}`).send({ ...seed.input, operationId: operation(), expectedVersion: 1, confirmed: true })).status).toBe(400);
    expect((await fixture.admin.groupTrainingSession.findUniqueOrThrow({ where: { id: created.body.targetId } })).version).toBe(1);
  });
});
