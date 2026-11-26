import request from "supertest";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ModuleProgressReceipt } from "@oak/shared";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";
import {changeModuleProgress} from "../../src/modules/enrollment/module-progress.service.js";
const fixture = createSecurityDatabase(); const helpers = renewalFoundationFixture(fixture); let server: AppRuntime;
const path = () => `/api/v1/admin/training/students/${fixture.alice.id}`;
const input = () => ({ operationId: randomUUID(), expectedVersion: 1, assessmentNote: "Synthetic private assessment.", confirmed: true });
async function token(id: string) { return (await createSession(id, {}, fixture.runtime)).sessionToken; }
function own(row: ModuleProgressReceipt) { fixture.ownRenewalRecord("module_progress", row.progressId); fixture.ownRenewalRecord("module_progress_revisions", row.revisionId); fixture.ownRenewalRecord("module_progress_operations", row.operationId); }

describe("mounted assessed module HTTP boundaries", () => {
  beforeAll(() => fixture.connect()); beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server.close()); afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });
  it("limits Module 3 reads to the own Student and blocks premature Admin writes", async () => {
    await helpers.source();
    const admin = await token(fixture.actor.id);
    const student = await token(fixture.alice.id);
    const endpoint = `${path()}/module-3`;
    const own = await request(server.app).get("/api/v1/student/training/module-3").set("Authorization", `Bearer ${student}`);
    expect(own.status).toBe(200);
    expect(own.headers["cache-control"]).toBe("no-store");
    expect(own.body).toEqual({ studentId: fixture.alice.id, eligible: false, version: 0, latestAttempt: null, promotion: null });
    expect((await request(server.app).get(endpoint).set("Authorization", `Bearer ${student}`)).status).toBe(403);
    const evaluation = { operationId: randomUUID(), expectedVersion: 0, result: "Passed", confirmed: true };
    expect((await request(server.app).post(`${endpoint}/evaluation`).set("Authorization", `Bearer ${student}`).send(evaluation)).status).toBe(403);
    expect((await request(server.app).post(`${endpoint}/evaluation`).set("Authorization", `Bearer ${admin}`).send(evaluation)).status).toBe(409);
    const promotion = { operationId: randomUUID(), expectedVersion: 0, evaluationId: randomUUID(), confirmed: true };
    expect((await request(server.app).post(`${endpoint}/promotion`).set("Authorization", `Bearer ${admin}`).send(promotion)).status).toBe(409);
  });

  it("requires checklists for new public completions while preserving historical replay/recovery/correction", async () => {
    await helpers.source(); const admin = await token(fixture.actor.id), student = await token(fixture.alice.id);
    expect((await request(server.app).get(`${path()}/progress`)).status).toBe(401);
    expect((await request(server.app).get(`${path()}/progress`).set("Authorization", `Bearer ${student}`)).status).toBe(403);
    const before = await request(server.app).get(`${path()}/progress`).set("Authorization", `Bearer ${admin}`);
    expect(before.status).toBe(200); expect(before.headers["cache-control"]).toBe("no-store"); expect(before.body.history).toEqual([]);
    expect(await fixture.admin.moduleProgress.count()).toBe(0);
    const value = input();
    expect((await request(server.app).post(`${path()}/modules/1/completion`).set("Authorization", `Bearer ${admin}`).send({ ...value, userId: fixture.bob.id })).status).toBe(400);
    expect((await request(server.app).post(`${path()}/modules/3/completion`).set("Authorization", `Bearer ${admin}`).send(value)).status).toBe(400);
    expect((await request(server.app).post(`${path()}/modules/1/completion`).set("Authorization", `Bearer ${student}`).send(value)).status).toBe(403);
    expect((await request(server.app).post(`${path()}/modules/1/completion`).set("Authorization", `Bearer ${admin}`).send(value)).status).toBe(409);
    expect(await fixture.admin.moduleProgress.count()).toBe(0);
    // Structural pre-checklist history, created through the retained private
    // maintenance routine; the public endpoint may only replay this old intent.
    const legacy=await fixture.asUser(fixture.actor.id,tx=>changeModuleProgress(tx,fixture.alice.id,"1",value,"COMPLETE"));own(legacy);
    const saved = await request(server.app).post(`${path()}/modules/1/completion`).set("Authorization", `Bearer ${admin}`).send(value);
    expect(saved.status).toBe(200); expect(saved.headers["cache-control"]).toBe("no-store");expect(saved.body).toEqual(legacy);
    expect(saved.body.progress).toMatchObject({ state: "Completed", version: 2 });
    expect(JSON.stringify(saved.body)).not.toContain(value.assessmentNote);
    const recovery = await request(server.app).get(`/api/v1/admin/training/module-operations/${value.operationId}`).set("Authorization", `Bearer ${admin}`);
    expect(recovery.status).toBe(200); expect(recovery.body).toEqual({ found: true, receipt: saved.body });
    const history = await request(server.app).get(`${path()}/progress?limit=1`).set("Authorization", `Bearer ${admin}`);
    expect(history.body.history[0].note).toBe(value.assessmentNote);
    const corrected = await request(server.app).post(`${path()}/modules/1/correction`).set("Authorization", `Bearer ${admin}`)
      .send({ operationId: randomUUID(), expectedVersion: 2, confirmed: true, reason: "Synthetic correction." });
    expect(corrected.status).toBe(200); own(corrected.body); expect(corrected.body.progress.state).toBe("InProgress");
    const auditsBeforeReplay = await fixture.admin.auditLog.count();
    const replay = await request(server.app).post(`${path()}/modules/1/completion`).set("Authorization", `Bearer ${admin}`).send(value);
    expect(replay.status).toBe(200); expect(replay.body).toEqual(saved.body);
    expect(await fixture.admin.auditLog.count()).toBe(auditsBeforeReplay);
    // The two denied Student requests also create legitimate permission audits.
    const moduleAudits = await fixture.admin.auditLog.findMany({ where: {
      targetEntity: "ModuleProgress", targetId: fixture.alice.id,
    }, select: { action: true } });
    expect(moduleAudits.map(row => row.action).sort()).toEqual(["MODULE_COMPLETED", "MODULE_COMPLETION_REVERSED"].sort());
  });
});
