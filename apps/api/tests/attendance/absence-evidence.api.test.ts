import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createAbsenceEvidenceService } from "../../src/modules/attendance/absence-evidence.service.js";
import { markAttendance } from "../../src/modules/attendance/attendance.service.js";
import { imageValidationFixtures } from "../../scripts/helpers/image-validation-fixtures.js";
import { checkAttendanceFoundationSecurity } from "../../scripts/helpers/attendance-security.js";
import { validateRegistrationImage, type ValidatedImage } from "../../src/modules/documents/image-validation.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { attendanceInput, attendanceSource, ownAttendanceResult } from "./helpers.js";

const fixture = createSecurityDatabase(); let server: AppRuntime;
let image: Awaited<ReturnType<typeof imageValidationFixtures>>[number]["input"];
let stored: ValidatedImage | null = null; const intents = new Set<string>();
const storage = {
  upload: vi.fn<(_key: string, value: ValidatedImage) => Promise<void>>(),
  remove: vi.fn<(_key: string) => Promise<void>>(),
  download: vi.fn<(_key: string) => Promise<{ bytes: Buffer; mimeType: "image/png" | "image/jpeg" }>>(),
};
const service = createAbsenceEvidenceService({ storage, client: fixture.runtime });
function operation() { const id = randomUUID(); fixture.ownAttendanceRecord("absence_operations", id); intents.add(id); return id; }
async function setup() {
  const source = await attendanceSource(fixture);
  const marked = ownAttendanceResult(fixture, await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, source.session.id,
    attendanceInput(fixture, [{ assignmentId: source.alice.id, expectedAttendanceVersion: 0, mark: "Absent" }]))));
  const attendanceId = marked.changes[0]!.attendanceId;
  const token = (await createSession(fixture.alice.id, {}, fixture.runtime)).sessionToken;
  return { source, token, input: { attendanceId, operationId: operation(), expectedAttendanceVersion: 1 } };
}
async function correct(seed: Awaited<ReturnType<typeof setup>>) {
  return ownAttendanceResult(fixture, await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, seed.source.session.id,
    attendanceInput(fixture, [{ assignmentId: seed.source.alice.id, expectedAttendanceVersion: 1, mark: "Present", correctionReason: "Synthetic correction" }]))));
}
const upload = (token: string, input: Awaited<ReturnType<typeof setup>>["input"]) => request(server.app)
  .post(`/api/v1/student/attendance/${input.attendanceId}/evidence`).set("Authorization", `Bearer ${token}`)
  .set("Content-Type", image.mimeType).set("X-File-Extension", image.mimeType === "image/png" ? "png" : "jpg")
  .set("X-Evidence-Operation-Id", input.operationId).set("X-Attendance-Version", String(input.expectedAttendanceVersion)).send(image.bytes);

describe("own episode-bound private absence evidence", () => {
  beforeAll(async () => { await fixture.connect(); image = (await imageValidationFixtures()).find(row => row.accepted)!.input; });
  beforeEach(async () => {
    await fixture.reset(); intents.clear(); stored = null;
    storage.upload.mockReset().mockImplementation(async (_key, value) => { stored = value; });
    storage.remove.mockReset().mockResolvedValue();
    storage.download.mockReset().mockImplementation(async () => { if (!stored) throw new Error("Synthetic missing object"); return { bytes: stored.bytes, mimeType: stored.mimeType }; });
    server = createApp({ absenceEvidenceStorage: storage });
  });
  afterEach(async () => {
    server.close();
    // Adopt only server-generated IDs for the upload operations explicitly registered by this test.
    const rows = await fixture.admin.absenceEvidence.findMany({ where: { operationId: { in: [...intents] } }, select: { id: true } });
    rows.forEach(row => fixture.ownAttendanceRecord("absence_evidence", row.id));
  });
  afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("keeps private fixed-path functions and direct medical tables restricted", async () => {
    await checkAttendanceFoundationSecurity(fixture.admin, "oak_api_test");
    await expect(fixture.runtime.absenceEvidence.findMany()).rejects.toThrow();
    await expect(fixture.runtime.$queryRaw`SELECT public.oak_absence_evidence_view(${randomUUID()}::uuid,'STUDENT')`).rejects.toThrow();
  });
  it("validates/upload-once, replays Ready and streams only own no-store bytes without provider URLs", async () => {
    const seed = await setup(); const response = await upload(seed.token, seed.input);
    expect(response.status).toBe(200); expect(response.body).toEqual({ evidenceId: expect.any(String), state: "Ready" });
    expect((await upload(seed.token, seed.input)).body).toEqual(response.body); expect(storage.upload).toHaveBeenCalledTimes(1);
    const status = await service.status(seed.token, seed.input); expect(status).toEqual(response.body);
    const statusPath = `/api/v1/student/attendance/${seed.input.attendanceId}/evidence/operations/${seed.input.operationId}`;
    const recovered = await request(server.app).get(statusPath).query({ version: 1 }).set("Authorization", `Bearer ${seed.token}`);
    expect(recovered.status).toBe(200); expect(recovered.body).toEqual(response.body);
    expect((await request(server.app).get(statusPath).query({ version: 1, userId: fixture.bob.id }).set("Authorization", `Bearer ${seed.token}`)).status).toBe(400);
    const row = await fixture.admin.absenceEvidence.findUniqueOrThrow({ where: { operationId: seed.input.operationId } });
    expect(row).toMatchObject({ studentId: fixture.alice.id, state: "READY", cleanupPending: false });
    expect(storage.upload.mock.calls[0]?.[0]).toBe(`absence/${fixture.alice.id}/${row.id}${row.mimeType === "image/png" ? ".png" : ".jpg"}`);
    const content = await request(server.app).get(`/api/v1/student/attendance/evidence/${row.id}/content`).set("Authorization", `Bearer ${seed.token}`);
    expect(content.status).toBe(200); expect(content.headers["cache-control"]).toBe("no-store");
    expect(Buffer.from(content.body)).toEqual((await validateRegistrationImage(image)).bytes);
    const bob = (await createSession(fixture.bob.id, {}, fixture.runtime)).sessionToken;
    expect((await request(server.app).get(`/api/v1/student/attendance/evidence/${row.id}/content`).set("Authorization", `Bearer ${bob}`)).status).toBe(409);
    expect((await request(server.app).get(`/api/v1/student/attendance/evidence/${row.id}/content`)).status).toBe(401);
    expect(await fixture.admin.absenceRequest.count()).toBe(0); expect(await fixture.admin.medicalCarryCredit.count()).toBe(0);
    expect(await fixture.admin.auditLog.count({ where: { action: "ABSENCE_EVIDENCE_READY" } })).toBe(1);
  });
  it("refuses foreign sources, wrong roles/stale versions and spoofed images before provider upload", async () => {
    const seed = await setup(); const bob = (await createSession(fixture.bob.id, {}, fixture.runtime)).sessionToken;
    const admin = (await createSession(fixture.actor.id, {}, fixture.runtime)).sessionToken;
    const foreign = await upload(bob, seed.input); const wrongRole = await upload(admin, seed.input);
    expect(foreign.status).toBe(409); expect(foreign.body.code).toBe("ATTENDANCE_CONFLICT");
    expect(wrongRole.status).toBe(403); expect(wrongRole.body.code).toBe("FORBIDDEN");
    await expect(service.upload(seed.token, { ...seed.input, expectedAttendanceVersion: 2 }, image)).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(service.upload(seed.token, seed.input, { ...image, bytes: Buffer.alloc(6000) })).rejects.toMatchObject({ code: "UPLOAD_INVALID" });
    expect(storage.upload).not.toHaveBeenCalled(); expect(await fixture.admin.absenceEvidence.count()).toBe(0);
  });
  it("rechecks the current absence after slow upload and keeps exact cleanup state after an Admin correction", async () => {
    const seed = await setup(); storage.upload.mockImplementationOnce(async () => { await correct(seed); });
    await expect(service.upload(seed.token, seed.input, image)).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    const row = await fixture.admin.absenceEvidence.findUniqueOrThrow({ where: { operationId: seed.input.operationId } });
    expect(row).toMatchObject({ state: "FAILED", cleanupPending: true, readyAt: null }); expect(storage.remove).toHaveBeenCalledWith(row.objectKey);
    await expect(service.content(seed.token, row.id, "STUDENT")).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
  });
  it("rejects a second in-flight attempt and blocks Ready after removal even if the original writer finishes late", async () => {
    const seed = await setup(); let started!: () => void; const begun = new Promise<void>(resolve => { started = resolve; });
    let finish!: () => void; const gate = new Promise<void>(resolve => { finish = resolve; });
    storage.upload.mockImplementationOnce(async () => { started(); await gate; });
    const first = service.upload(seed.token, seed.input, image); const rejected = expect(first).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await begun;
    try {
      await expect(service.upload(seed.token, seed.input, image)).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
      expect(await service.remove(seed.token, seed.input)).toMatchObject({ state: "CleanupPending", retryAfterSeconds: 120 });
    } finally { finish(); }
    await rejected; expect(storage.upload).toHaveBeenCalledTimes(1);
    expect(await service.status(seed.token, seed.input)).toMatchObject({ state: "CleanupPending" });
    expect(storage.remove.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
  it("retains failed compensation for explicit owner-scoped retry without leaking diagnostics", async () => {
    const seed = await setup(); storage.upload.mockRejectedValueOnce(new Error("private-provider-diagnostic"));
    storage.remove.mockRejectedValueOnce(new Error("private-delete-diagnostic"));
    await expect(service.upload(seed.token, seed.input, image)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(await service.status(seed.token, seed.input)).toMatchObject({ state: "CleanupPending" });
    expect(await service.remove(seed.token, seed.input)).toMatchObject({ state: "CleanupPending" });
    await expect(service.upload(seed.token, seed.input, image)).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    expect(await fixture.admin.absenceEvidence.count()).toBe(1);
  });
  it("prevents viewing bytes if removal wins during a slow download", async () => {
    const seed = await setup(); const ready = await service.upload(seed.token, seed.input, image);
    storage.download.mockImplementationOnce(async () => { await service.remove(seed.token, seed.input); return { bytes: stored!.bytes, mimeType: stored!.mimeType }; });
    await expect(service.content(seed.token, ready.evidenceId, "STUDENT")).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
  });
  it("acknowledges quiescent cleanup without resurrecting Ready and retains a repeatable exact tombstone", async () => {
    const seed = await setup(); const record = await fixture.admin.attendanceRecord.findUniqueOrThrow({ where: { id: seed.input.attendanceId } });
    const id = randomUUID(); fixture.ownAttendanceRecord("absence_evidence", id);
    const earlier = new Date(Date.now() - 180_000);
    await fixture.admin.absenceOperation.create({ data: { operationId: seed.input.operationId, actorId: fixture.alice.id, kind: "EVIDENCE", targetId: record.id,
      requestHash: "a".repeat(64), receipt: { evidenceId: id, attendanceVersion: 1 } } });
    const key = `absence/${fixture.alice.id}/${id}.png`;
    await fixture.admin.absenceEvidence.create({ data: { id, operationId: seed.input.operationId, attendanceId: record.id, studentId: fixture.alice.id,
      entitlementId: record.entitlementId, episodeId: record.absenceEpisodeId!, objectKey: key, mimeType: "image/png", byteSize: 5120, checksum: "a".repeat(64),
      width: 400, height: 400, createdAt: earlier, state: "READY", readyAt: earlier } });
    expect(await service.remove(seed.token, seed.input)).toEqual({ evidenceId: id, state: "Unavailable", retryAfterSeconds: 0 });
    expect(await service.status(seed.token, seed.input)).toEqual({ evidenceId: id, state: "Unavailable" });
    await service.remove(seed.token, seed.input); expect(storage.remove.mock.calls.map(call => call[0])).toEqual([key, key]);
    expect(await fixture.admin.absenceEvidence.findUniqueOrThrow({ where: { id } })).toMatchObject({ state: "FAILED", readyAt: null, cleanupPending: false });
    await expect(service.content(seed.token, id, "STUDENT")).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
  });
  it("preserves attached historical evidence for own/Admin viewing and refuses its cleanup", async () => {
    const seed = await setup(); const ready = await service.upload(seed.token, seed.input, image);
    const row = await fixture.admin.absenceEvidence.findUniqueOrThrow({ where: { id: ready.evidenceId } });
    const submit = operation(); const requestId = randomUUID(); fixture.ownAttendanceRecord("absence_requests", requestId);
    await fixture.admin.absenceOperation.create({ data: { operationId: submit, actorId: fixture.alice.id, kind: "SUBMIT", targetId: row.attendanceId, requestHash: "a".repeat(64), receipt: {} } });
    await fixture.admin.absenceRequest.create({ data: { id: requestId, operationId: submit, attendanceId: row.attendanceId, studentId: row.studentId,
      entitlementId: row.entitlementId, episodeId: row.episodeId, evidenceId: row.id, version: 1, explanation: "Synthetic own explanation" } });
    await expect(service.remove(seed.token, seed.input)).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await correct(seed); const admin = (await createSession(fixture.actor.id, {}, fixture.runtime)).sessionToken;
    const sanitized = await validateRegistrationImage(image);
    expect((await service.content(admin, row.id, "ADMIN")).bytes).toEqual(sanitized.bytes);
    expect((await service.content(seed.token, row.id, "STUDENT")).bytes).toEqual(sanitized.bytes);
  });
  it("hides unsubmitted images from Admin and rejects mismatched stored content", async () => {
    const seed = await setup(); const ready = await service.upload(seed.token, seed.input, image);
    const admin = (await createSession(fixture.actor.id, {}, fixture.runtime)).sessionToken;
    await expect(service.content(admin, ready.evidenceId, "ADMIN")).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    storage.download.mockResolvedValueOnce({ bytes: Buffer.alloc(6000), mimeType: "image/png" });
    await expect(service.content(seed.token, ready.evidenceId, "STUDENT")).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });
});
