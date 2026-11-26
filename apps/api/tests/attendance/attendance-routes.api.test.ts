import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AttendanceMarkReceipt } from "@oak/shared";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "../scheduling/helpers.js";

const fixture = createSecurityDatabase(); let server: AppRuntime;
const base = "/api/v1/admin/attendance";
const history = () => schedulingFixture(fixture, { confirmationAt: new Date(Date.now() - 2 * 86_400_000), sessionAt: new Date(Date.now() - 3 * 3_600_000) });
async function token(userId: string) { return (await createSession(userId, {}, fixture.runtime)).sessionToken; }
function operation() { const id = randomUUID(); fixture.ownAttendanceRecord("attendance_operations", id); return id; }
function own(receipt: AttendanceMarkReceipt) {
  for (const row of receipt.changes) {
    fixture.ownAttendanceRecord("attendance_records", row.attendanceId); fixture.ownAttendanceRecord("attendance_revisions", row.revisionId);
    fixture.ownAttendanceRecord("package_session_entries", row.entryId);
    if (row.medicalCreditRevisionId) fixture.ownAttendanceRecord("medical_credit_revisions", row.medicalCreditRevisionId);
  }
}

describe("mounted attendance marking and original-operation HTTP boundary", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server.close());
  afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("commits one confirmed mark/correction and returns the original result on replay/recovery", async () => {
    const seed = await history(); const admin = await token(fixture.actor.id);
    const input = { operationId: operation(), expectedSessionVersion: 1, confirmed: true,
      changes: [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }] };
    const path = `${base}/sessions/${seed.session.id}/marks`;
    const first = await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send(input);
    expect(first.status).toBe(200); expect(first.headers["cache-control"]).toBe("no-store"); own(first.body);
    expect(first.body.changes[0]).toMatchObject({ mark: "Present", debitDelta: 1, version: 1 });
    const correction = await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send({ ...input, operationId: operation(),
      changes: [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 1, mark: "Absent", correctionReason: "Synthetic correction" }] });
    expect(correction.status).toBe(200); own(correction.body);
    const replay = await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send(input);
    expect(replay.status).toBe(200); expect(replay.body).toEqual(first.body);
    const recovered = await request(server.app).get(`${base}/operations/${input.operationId}`).set("Authorization", `Bearer ${admin}`);
    expect(recovered.status).toBe(200); expect(recovered.headers["cache-control"]).toBe("no-store"); expect(recovered.body).toEqual(first.body);
    expect(await fixture.admin.attendanceOperation.count()).toBe(2);
    expect(await fixture.admin.packageSessionEntry.count()).toBe(2);
    expect(await fixture.admin.auditLog.count()).toBe(2);
  });

  it("keeps original receipts private to their actual Admin actor", async () => {
    const seed = await history(); const admin = await token(fixture.actor.id);
    const input = { operationId: operation(), expectedSessionVersion: 1, confirmed: true,
      changes: [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }] };
    const first = await request(server.app).post(`${base}/sessions/${seed.session.id}/marks`).set("Authorization", `Bearer ${admin}`).send(input);
    expect(first.status).toBe(200); own(first.body);
    const other = randomUUID(); const email = `${other}@example.test`; fixture.ownCreatedUser(other, email);
    const password = await fixture.admin.user.findUniqueOrThrow({ where: { id: fixture.actor.id }, select: { passwordHash: true } });
    await fixture.admin.user.create({ data: { id: other, email, displayName: "Synthetic Second Admin", passwordHash: password.passwordHash,
      role: "ADMIN", status: "ACTIVE", emailVerifiedAt: new Date() } });
    const second = await token(other);
    const foreign = await request(server.app).get(`${base}/operations/${input.operationId}`).set("Authorization", `Bearer ${second}`);
    expect(foreign.status).toBe(200); expect(foreign.body).toBeNull();
    const reused = await request(server.app).post(`${base}/sessions/${seed.session.id}/marks`).set("Authorization", `Bearer ${second}`).send(input);
    expect(reused.status).toBe(409); expect(reused.body.code).toBe("ATTENDANCE_CONFLICT");
    const unknown = await request(server.app).get(`${base}/operations/${randomUUID()}`).set("Authorization", `Bearer ${admin}`);
    expect(unknown.status).toBe(200); expect(unknown.body).toBeNull();
    expect(await fixture.admin.packageSessionEntry.count()).toBe(1);
  });

  it("rejects missing/Student sessions, forged fields, query overrides and missing correction reasons", async () => {
    const seed = await history(); const admin = await token(fixture.actor.id); const student = await token(fixture.alice.id);
    const input = { operationId: operation(), expectedSessionVersion: 1, confirmed: true,
      changes: [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }] };
    const path = `${base}/sessions/${seed.session.id}/marks`;
    expect((await request(server.app).post(path).send(input)).status).toBe(401);
    expect((await request(server.app).post(path).set("Authorization", `Bearer ${student}`).send(input)).status).toBe(403);
    expect((await request(server.app).get(`${base}/operations/${input.operationId}`).set("Authorization", `Bearer ${student}`)).status).toBe(403);
    for (const patch of [{ confirmed: false }, { usedSessions: 1 }, { changes: [{ ...input.changes[0], expectedAttendanceVersion: 1 }] }]) {
      const response = await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send({ ...input, ...patch });
      expect(response.status).toBe(400); expect(response.body.code).toBe("VALIDATION_ERROR");
    }
    expect((await request(server.app).post(`${path}?activity=background`).set("Authorization", `Bearer ${admin}`).send(input)).status).toBe(400);
    expect((await request(server.app).get(`${base}/operations/${input.operationId}?userId=${fixture.alice.id}`).set("Authorization", `Bearer ${admin}`)).status).toBe(400);
    expect(await fixture.admin.attendanceOperation.count()).toBe(0);
  });

  it("reports safe not-started/conflict/size failures without writing attendance", async () => {
    const seed = await schedulingFixture(fixture, { confirmationAt: new Date(Date.now() - 86_400_000), sessionAt: new Date(Date.now() + 3_600_000) });
    const admin = await token(fixture.actor.id);
    const input = { operationId: operation(), expectedSessionVersion: 1, confirmed: true,
      changes: [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }] };
    const path = `${base}/sessions/${seed.session.id}/marks`;
    const early = await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send(input);
    expect(early.status).toBe(409); expect(early.body.code).toBe("ATTENDANCE_NOT_STARTED");
    const stale = await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send({ ...input, expectedSessionVersion: 2 });
    expect(stale.status).toBe(409); expect(stale.body.code).toBe("ATTENDANCE_CONFLICT");
    const large = await request(server.app).post(path).set("Authorization", `Bearer ${admin}`).send({ ...input, padding: "x".repeat(11_000) });
    expect(large.status).toBe(413); expect(large.body.code).toBe("PAYLOAD_TOO_LARGE");
    expect(await fixture.admin.attendanceRecord.count()).toBe(0);
    expect(await fixture.admin.auditLog.count()).toBe(0);
  });
});
