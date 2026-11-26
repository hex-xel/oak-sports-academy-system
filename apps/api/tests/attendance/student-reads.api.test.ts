import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { markAttendance } from "../../src/modules/attendance/attendance.service.js";
import { getOwnAttendanceSummary, listOwnAttendance, getOwnAbsenceRequest } from "../../src/modules/attendance/student-attendance.service.js";
import { attendanceHistoryQuerySchema, attendanceSummaryQuerySchema, ownAbsenceRequestQuerySchema } from "../../src/modules/attendance/attendance.schemas.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "../scheduling/helpers.js";
import type { AttendanceTable } from "../../scripts/helpers/attendance-security.js";
import { attendanceInput, attendanceSource, attendanceSnapshot, ownAttendanceResult, secondAttendanceClass } from "./helpers.js";

const fixture = createSecurityDatabase(); let server: AppRuntime;
const base = "/api/v1/student/attendance";
const day = (date: Date) => new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
const range = (date: Date) => ({ from: day(date), to: day(date) });
const owned = (table: AttendanceTable) => { const id = randomUUID(); fixture.ownAttendanceRecord(table, id); return id; };
async function token(userId: string) { return (await createSession(userId, {}, fixture.runtime)).sessionToken; }
async function mark(sessionId: string, assignmentId: string, value: "Present" | "Absent" | "Unmarked", version = 0) {
  return ownAttendanceResult(fixture, await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, sessionId,
    attendanceInput(fixture, [{ assignmentId, mark: value, expectedAttendanceVersion: version, ...(version ? { correctionReason: "Synthetic correction" } : {}) }]))));
}
// Structural own medical rows exercise read projection, not the future submission/review workflow or Storage.
async function reason(attendanceId: string, version = 1, decision: "REJECT" | "APPROVE_MEDICAL" | null = null, withEvidence = false) {
  const row = await fixture.admin.attendanceRecord.findUniqueOrThrow({ where: { id: attendanceId } });
  const submit = owned("absence_operations");
  await fixture.admin.absenceOperation.create({ data: { operationId: submit, actorId: row.studentId, kind: "SUBMIT", targetId: row.id, requestHash: "a".repeat(64), receipt: {} } });
  let evidenceId: string | null = null;
  if (withEvidence) {
    evidenceId = owned("absence_evidence"); const operationId = owned("absence_operations");
    await fixture.admin.absenceOperation.create({ data: { operationId, actorId: row.studentId, kind: "EVIDENCE", targetId: row.id, requestHash: "b".repeat(64), receipt: {} } });
    await fixture.admin.absenceEvidence.create({ data: { id: evidenceId, operationId, attendanceId: row.id, studentId: row.studentId,
      entitlementId: row.entitlementId, episodeId: row.absenceEpisodeId!, objectKey: `absence/${row.studentId}/${evidenceId}.png`,
      mimeType: "image/png", byteSize: 5120, checksum: "b".repeat(64), width: 400, height: 400, state: "READY", readyAt: new Date() } });
  }
  const value = await fixture.admin.absenceRequest.create({ data: { id: owned("absence_requests"), operationId: submit, attendanceId: row.id,
    studentId: row.studentId, entitlementId: row.entitlementId, episodeId: row.absenceEpisodeId!, version,
    explanation: `Synthetic own explanation ${version}`, evidenceId } });
  if (decision) {
    const operationId = owned("absence_operations");
    await fixture.admin.absenceOperation.create({ data: { operationId, actorId: fixture.actor.id, kind: "DECIDE", targetId: value.id, requestHash: "c".repeat(64), receipt: {} } });
    const saved = await fixture.admin.absenceDecision.create({ data: { id: owned("absence_decisions"), requestId: value.id,
      attendanceId: row.id, studentId: row.studentId, episodeId: row.absenceEpisodeId!, operationId, actorId: fixture.actor.id,
      expectedAttendanceVersion: row.version, decision, reason: "Synthetic safe feedback" } });
    await fixture.admin.absenceRequest.update({ where: { id: value.id }, data: { state: decision === "REJECT" ? "REJECTED" : "APPROVED" } });
    if (decision === "APPROVE_MEDICAL") {
      const creditId = owned("medical_carry_credits");
      await fixture.admin.medicalCarryCredit.create({ data: { id: creditId, attendanceId: row.id, studentId: row.studentId,
        entitlementId: row.entitlementId, episodeId: row.absenceEpisodeId!, sourceDecisionId: saved.id, state: "AVAILABLE", version: 1 } });
      await fixture.admin.medicalCreditRevision.create({ data: { id: owned("medical_credit_revisions"), creditId, attendanceId: row.id,
        studentId: row.studentId, entitlementId: row.entitlementId, episodeId: row.absenceEpisodeId!, sourceDecisionId: saved.id,
        version: 1, action: "EARN", operationId, actorId: fixture.actor.id } });
    }
  }
  return value;
}

describe("T013 own Student attendance read boundary", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server.close());
  afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("distinguishes not enrolled, no range records and an unmarked denominator without creating rows", async () => {
    const query = range(new Date());
    expect(await fixture.asUser(fixture.alice.id, tx => getOwnAttendanceSummary(tx, query))).toMatchObject({ availability: "not-enrolled", balance: null, attendanceRate: null, markedCount: 0 });
    const seed = await attendanceSource(fixture); const before = await attendanceSnapshot(fixture);
    const summary = await fixture.asUser(fixture.alice.id, tx => getOwnAttendanceSummary(tx, range(seed.session.startsAt)));
    expect(summary).toMatchObject({ availability: "records", present: 0, absent: 0, unmarked: 1, attendanceRate: null, markedCount: 0,
      balance: { totalSessions: 10, usedSessions: 0, remainingSessions: 10, unconsumedReservations: 1 } });
    const empty = { from: "1900-01-01", to: "1900-01-02" };
    expect(await fixture.asUser(fixture.alice.id, tx => getOwnAttendanceSummary(tx, empty))).toMatchObject({ availability: "no-records", attendanceRate: null, balance: { remainingSessions: 10 } });
    expect((await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, empty))).items).toEqual([]);
    expect(await attendanceSnapshot(fixture)).toEqual(before);
  });

  it("uses own marks, filter-independent range totals and current package consumption without double reservations", async () => {
    const seed = await attendanceSource(fixture); const next = await secondAttendanceClass(fixture, seed);
    await mark(seed.session.id, seed.alice.id, "Present"); await mark(next.session.id, next.assignment.id, "Absent");
    const query = { from: day(seed.session.startsAt), to: day(next.session.startsAt) };
    const summary = await fixture.asUser(fixture.alice.id, tx => getOwnAttendanceSummary(tx, query));
    expect(summary).toMatchObject({ present: 1, absent: 1, unmarked: 0, markedCount: 2, attendanceRate: 50,
      balance: { usedSessions: 2, remainingSessions: 8, unconsumedReservations: 0 } });
    expect((await fixture.asUser(fixture.bob.id, tx => getOwnAttendanceSummary(tx, query)))).toMatchObject({ present: 0, absent: 0, unmarked: 1, markedCount: 0, attendanceRate: null });
    const onlyAbsent = await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, { ...query, filter: "absent" }));
    expect(onlyAbsent.items.map(row => row.assignmentId)).toEqual([next.assignment.id]);
    await mark(next.session.id, next.assignment.id, "Unmarked", 1);
    expect(await fixture.asUser(fixture.alice.id, tx => getOwnAttendanceSummary(tx, query))).toMatchObject({ present: 1, absent: 0, unmarked: 1,
      markedCount: 1, attendanceRate: 100, balance: { usedSessions: 1, remainingSessions: 9, unconsumedReservations: 1 } });
  });

  it("reconciles Home, own summary and the debit journal across mark/correct/reset without rewriting Training receipts", async () => {
    const seed = await attendanceSource(fixture);
    // Structural scheduling setup omits the application's final runtime enrollment status.
    // Align this owned fixture with the real confirmed-payment flow before testing Home.
    await fixture.admin.registrationApplication.updateMany({ where: { userId: fixture.alice.id }, data: { status: "ENROLLED" } });
    const auth = await token(fixture.alice.id); const query = range(seed.session.startsAt);
    const payment = await request(server.app).get("/api/v1/student/payments?limit=20").set("Authorization", `Bearer ${auth}`);
    expect(payment.status).toBe(200); expect(payment.body.items[0]?.status).toBe("Confirmed");
    const originalGrant = await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.aliceGrant.id } });
    for (const step of [
      { value: "Unmarked", version: -1, used: 0, present: 0, absent: 0, unmarked: 1 },
      { value: "Present", version: 0, used: 1, present: 1, absent: 0, unmarked: 0 },
      { value: "Absent", version: 1, used: 1, present: 0, absent: 1, unmarked: 0 },
      { value: "Unmarked", version: 2, used: 0, present: 0, absent: 0, unmarked: 1 },
    ] as const) {
      if (step.version >= 0) await mark(seed.session.id, seed.alice.id, step.value, step.version);
      const home = await request(server.app).get("/api/v1/student/home?activity=interactive").set("Authorization", `Bearer ${auth}`);
      const summary = await request(server.app).get(`${base}/summary`).query({ ...query, activity: "interactive" }).set("Authorization", `Bearer ${auth}`);
      expect(home.status).toBe(200); expect(summary.status).toBe(200);
      expect(home.body.sessionBalance).toEqual({ availability: "recorded", value: { packageId: seed.aliceGrant.id, total: 10, used: step.used, remaining: 10 - step.used } });
      expect(summary.body).toMatchObject({ present: step.present, absent: step.absent, unmarked: step.unmarked,
        balance: { usedSessions: step.used, remainingSessions: 10 - step.used, unconsumedReservations: 1 - step.used } });
      const journal = await fixture.admin.packageSessionEntry.aggregate({ where: { entitlementId: seed.aliceGrant.id }, _sum: { delta: true } });
      expect(journal._sum.delta ?? 0).toBe(step.used);
      const history = await request(server.app).get("/api/v1/student/payments?limit=20").set("Authorization", `Bearer ${auth}`);
      expect(history.status).toBe(200); expect(history.body).toEqual(payment.body);
    }
    const finalGrant = await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.aliceGrant.id } });
    expect(finalGrant).toEqual(originalGrant);
    expect(await fixture.admin.sessionAssignment.count({ where: { sessionId: seed.session.id, state: "ACTIVE" } })).toBe(2);
  });

  it("retains expired historical paid-package records without extending validity", async () => {
    const seed = await schedulingFixture(fixture, { confirmationAt: new Date(Date.now() - 45 * 86_400_000), sessionAt: new Date(Date.now() - 44 * 86_400_000) });
    expect(seed.aliceGrant.endsAt.getTime()).toBeLessThan(Date.now());
    await mark(seed.session.id, seed.alice.id, "Present");
    const query = range(seed.session.startsAt);
    expect((await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, query))).items[0]?.mark).toBe("Present");
    expect(await fixture.asUser(fixture.alice.id, tx => getOwnAttendanceSummary(tx, query))).toMatchObject({ attendanceRate: 100, balance: { usedSessions: 1, remainingSessions: 9 } });
    expect((await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.aliceGrant.id } })).endsAt).toEqual(seed.aliceGrant.endsAt);
  });

  it("uses session and assignment tie-breakers for identical start instants", async () => {
    const seed = await attendanceSource(fixture); const next = await secondAttendanceClass(fixture, seed);
    await fixture.admin.groupTrainingSession.update({ where: { id: next.session.id }, data: { version: 2, startsAt: seed.session.startsAt, endsAt: seed.session.endsAt } });
    const query = { ...range(seed.session.startsAt), limit: 1 };
    const first = await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, query));
    const second = await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, { ...query, cursor: first.nextCursor! }));
    expect([...first.items, ...second.items].map(row => row.sessionId)).toEqual([seed.session.id, next.session.id].sort().reverse());
    expect(second.nextCursor).toBeNull();
  });

  it("paginates descending without duplicates and refuses cross-account/range/filter or changed anchors", async () => {
    const seed = await attendanceSource(fixture); const next = await secondAttendanceClass(fixture, seed);
    const query = { from: day(seed.session.startsAt), to: day(next.session.startsAt), limit: 1 };
    const first = await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, query));
    expect(first.items.map(row => row.sessionId)).toEqual([next.session.id]); expect(first.nextCursor).not.toBeNull();
    const second = await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, { ...query, cursor: first.nextCursor! }));
    expect(second.items.map(row => row.sessionId)).toEqual([seed.session.id]); expect(second.nextCursor).toBeNull();
    for (const override of [{ filter: "unmarked" }, { from: "1900-01-01", to: "1900-01-02" }]) {
      await expect(fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, { ...query, ...override, cursor: first.nextCursor! }))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    }
    await expect(fixture.asUser(fixture.bob.id, tx => listOwnAttendance(tx, { ...query, cursor: first.nextCursor! }))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    const forged = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8")) as Record<string, unknown>;
    forged["sessionId"] = randomUUID();
    await expect(fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, { ...query, cursor: Buffer.from(JSON.stringify(forged)).toString("base64url") }))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    const filtered = await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, { ...query, filter: "unmarked" }));
    await mark(next.session.id, next.assignment.id, "Present");
    await expect(fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, { ...query, filter: "unmarked", cursor: filtered.nextCursor! }))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
  });

  it("uses Manila date boundaries, includes started ongoing classes and excludes future/Draft/cancelled/released sources", async () => {
    const seed = await attendanceSource(fixture); const next = await secondAttendanceClass(fixture, seed);
    const boundary = Date.parse(`${day(seed.session.startsAt)}T00:00:00+08:00`);
    await fixture.admin.groupTrainingSession.update({ where: { id: next.session.id }, data: { version: 2, startsAt: new Date(boundary), endsAt: new Date(boundary + 90 * 60_000) } });
    const query = range(new Date(boundary));
    expect((await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, query))).items.map(row => row.sessionId)).toContain(next.session.id);
    await fixture.admin.groupTrainingSession.update({ where: { id: next.session.id }, data: { version: 3, startsAt: new Date(boundary + 86_400_000), endsAt: new Date(boundary + 86_400_000 + 90 * 60_000) } });
    expect((await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, query))).items.map(row => row.sessionId)).not.toContain(next.session.id);
    const ongoingStart = new Date(Date.now() - 30 * 60_000);
    await fixture.admin.groupTrainingSession.update({ where: { id: next.session.id }, data: { version: 4, startsAt: ongoingStart, endsAt: new Date(ongoingStart.getTime() + 90 * 60_000) } });
    expect((await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, range(ongoingStart)))).items.map(row => row.sessionId)).toContain(next.session.id);
    const futureStart = new Date(Date.now() + 3_600_000);
    await fixture.admin.groupTrainingSession.update({ where: { id: next.session.id }, data: { version: 5, startsAt: futureStart, endsAt: new Date(futureStart.getTime() + 90 * 60_000) } });
    expect((await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, range(futureStart)))).items.map(row => row.sessionId)).not.toContain(next.session.id);
    const draft = await fixture.admin.groupTrainingSession.create({ data: { id: seed.owned("group_training_sessions"),
      ageBandId: seed.band.id, ageBandVersion: 1, coachId: seed.coach.id, areaId: seed.area.id, studentType: "NEW_WHITE_BELT",
      startsAt: seed.session.startsAt, endsAt: seed.session.endsAt, state: "DRAFT", displaySnapshot: { coachName: seed.coach.displayName, areaName: seed.area.displayName },
      createdById: fixture.actor.id, updatedById: fixture.actor.id } });
    await fixture.admin.sessionAssignment.create({ data: { id: seed.owned("session_assignments"), sessionId: draft.id, studentId: fixture.alice.id,
      entitlementId: seed.aliceGrant.id, eligibilitySnapshot: {}, createdById: fixture.actor.id } });
    expect((await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, range(seed.session.startsAt)))).items.map(row => row.sessionId)).not.toContain(draft.id);
    await fixture.admin.sessionAssignment.update({ where: { id: seed.bob.id }, data: { state: "RELEASED", version: 2, releasedAt: new Date(), releaseReason: "Synthetic release" } });
    expect((await fixture.asUser(fixture.bob.id, tx => listOwnAttendance(tx, range(seed.session.startsAt)))).items).toEqual([]);
    await fixture.admin.groupTrainingSession.update({ where: { id: seed.session.id }, data: { state: "CANCELLED", version: 2, cancelledAt: new Date(), cancellationReason: "Synthetic cancellation" } });
    expect((await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, range(seed.session.startsAt)))).items.map(row => row.sessionId)).not.toContain(seed.session.id);
  });

  it("projects own request versions and Ready metadata, refusing foreign requests/cursors and hiding private fields", async () => {
    const seed = await attendanceSource(fixture); const marked = await mark(seed.session.id, seed.alice.id, "Absent");
    const first = await reason(marked.changes[0]!.attendanceId, 1, "REJECT", true);
    const latest = await reason(marked.changes[0]!.attendanceId, 2);
    const bobMark = await mark(seed.session.id, seed.bob.id, "Absent"); const foreign = await reason(bobMark.changes[0]!.attendanceId);
    const before = await attendanceSnapshot(fixture);
    const result = await fixture.asUser(fixture.alice.id, tx => getOwnAbsenceRequest(tx, latest.id, { limit: 1 }));
    expect(result.request).toMatchObject({ id: latest.id, state: "Pending", explanation: "Synthetic own explanation 2", decision: null });
    expect(result.history.map(row => row.id)).toEqual([latest.id]); expect(result.nextCursor).toBe(latest.id);
    const older = await fixture.asUser(fixture.alice.id, tx => getOwnAbsenceRequest(tx, latest.id, { cursor: result.nextCursor!, limit: 1 }));
    expect(older.history[0]).toMatchObject({ id: first.id, state: "Rejected", evidence: { mimeType: "image/png", byteSize: 5120 }, decision: { reason: "Synthetic safe feedback" } });
    expect(older.nextCursor).toBeNull();
    for (const id of [foreign.id, randomUUID()]) await expect(fixture.asUser(fixture.alice.id, tx => getOwnAbsenceRequest(tx, id, {}))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(fixture.asUser(fixture.alice.id, tx => getOwnAbsenceRequest(tx, latest.id, { cursor: foreign.id }))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    const text = JSON.stringify({ result, older });
    for (const secret of ["objectKey", "checksum", "requestHash", "actorId", "operationId", "episodeId", "absence/", fixture.bob.id]) expect(text).not.toContain(secret);
    const list = await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, range(seed.session.startsAt)));
    expect(list.items[0]?.request).toEqual({ id: latest.id, version: 2, state: "Pending" });
    expect(JSON.stringify(list)).not.toContain("Synthetic own explanation");
    expect(await attendanceSnapshot(fixture)).toEqual(before);
  });

  it("keeps approved medical absence Absent, counts future-only credit and retains superseded history after correction", async () => {
    const seed = await attendanceSource(fixture); const marked = await mark(seed.session.id, seed.alice.id, "Absent");
    const approved = await reason(marked.changes[0]!.attendanceId, 1, "APPROVE_MEDICAL");
    const query = range(seed.session.startsAt);
    expect(await fixture.asUser(fixture.alice.id, tx => getOwnAttendanceSummary(tx, query))).toMatchObject({ present: 0, absent: 1, attendanceRate: 0,
      availableMedicalCredits: 1, balance: { usedSessions: 1, remainingSessions: 9 } });
    await mark(seed.session.id, seed.alice.id, "Present", 1);
    expect(await fixture.asUser(fixture.alice.id, tx => getOwnAttendanceSummary(tx, query))).toMatchObject({ present: 1, absent: 0, attendanceRate: 100,
      availableMedicalCredits: 0, balance: { usedSessions: 1, remainingSessions: 9 } });
    const history = await fixture.asUser(fixture.alice.id, tx => listOwnAttendance(tx, query));
    expect(history.items[0]).toMatchObject({ mark: "Present", request: null, medicalCreditState: "Void" });
    const previous = await fixture.asUser(fixture.alice.id, tx => getOwnAbsenceRequest(tx, approved.id, {}));
    expect(previous.request.state).toBe("Approved"); expect(previous.request.supersededAt).not.toBeNull();
  });

  it("mounts protected no-store reads, rejects override queries, and validates the separately implemented submission route", async () => {
    const seed = await attendanceSource(fixture); const query = range(seed.session.startsAt); const auth = await token(fixture.alice.id);
    expect((await request(server.app).get(base).query(query)).status).toBe(401);
    const good = await request(server.app).get(base).query(query).set("Authorization", `Bearer ${auth}`);
    expect(good.status).toBe(200); expect(good.headers["cache-control"]).toBe("no-store");
    expect(good.body.studentId).toBe(fixture.alice.id);
    for (const bad of [{ userId: fixture.bob.id }, { filter: "other" }, { limit: 51 }, { cursor: "invalid" }, { from: "2026-02-30" }, { from: "1900-01-01", to: "1900-03-01" }]) {
      expect((await request(server.app).get(base).query({ ...query, ...bad }).set("Authorization", `Bearer ${auth}`)).status).toBe(400);
    }
    expect((await request(server.app).get(`${base}/summary`).query({ ...query, filter: "present" }).set("Authorization", `Bearer ${auth}`)).status).toBe(400);
    expect((await request(server.app).post(`${base}/${randomUUID()}/explanations`).set("Authorization", `Bearer ${auth}`).send({ explanation: "Synthetic" })).status).toBe(400);
    await expect(fixture.asUser(fixture.actor.id, tx => getOwnAttendanceSummary(tx, query))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.oak_attendance_student_summary(${query.from}::date,${query.to}::date)`).rejects.toThrow();
    await expect(fixture.asUser(fixture.alice.id, tx => tx.$queryRaw`SELECT * FROM public.oak_attendance_own_rows(${fixture.bob.id}::uuid,${query.from}::date,${query.to}::date,clock_timestamp())`)).rejects.toThrow();
    await expect(fixture.runtime.absenceRequest.findMany()).rejects.toThrow();
  });

  it("does not renew on background or failed requests, but renews successful explicit refresh", async () => {
    const seed = await attendanceSource(fixture); const query = range(seed.session.startsAt); const auth = await token(fixture.alice.id);
    await fixture.admin.$executeRaw`UPDATE public.sessions SET
      "createdAt"=(statement_timestamp() AT TIME ZONE 'UTC')-INTERVAL '2 minutes',
      "lastActivityAt"=(statement_timestamp() AT TIME ZONE 'UTC')-INTERVAL '1 minute',
      "idleExpiresAt"=(statement_timestamp() AT TIME ZONE 'UTC')+INTERVAL '5 minutes' WHERE "userId"=${fixture.alice.id}::uuid`;
    const sessions = () => fixture.admin.session.findMany({ where: { userId: fixture.alice.id }, orderBy: { id: "asc" } });
    const before = await sessions();
    expect((await request(server.app).get(`${base}/summary`).query(query).set("Authorization", `Bearer ${auth}`)).status).toBe(200);
    expect(await sessions()).toEqual(before);
    expect((await request(server.app).get(base).query({ ...query, activity: "interactive", userId: fixture.bob.id }).set("Authorization", `Bearer ${auth}`)).status).toBe(400);
    expect(await sessions()).toEqual(before);
    expect((await request(server.app).get(base).query({ ...query, activity: "interactive" }).set("Authorization", `Bearer ${auth}`)).status).toBe(200);
    expect((await sessions()).some(row => before.some(old => old.id === row.id && row.lastActivityAt > old.lastActivityAt))).toBe(true);
  });
});

describe("own attendance strict read schemas", () => {
  it("bounds inclusive range and separates summary/history/request pagination", () => {
    expect(attendanceHistoryQuerySchema.safeParse({ from: "2026-01-01", to: "2026-02-11" }).success).toBe(true);
    expect(attendanceHistoryQuerySchema.safeParse({ from: "2026-01-01", to: "2026-02-12" }).success).toBe(false);
    expect(attendanceSummaryQuerySchema.safeParse({ from: "2026-01-01", to: "2026-01-31", limit: 1 }).success).toBe(false);
    expect(ownAbsenceRequestQuerySchema.safeParse({ cursor: randomUUID(), limit: 50 }).success).toBe(true);
    expect(ownAbsenceRequestQuerySchema.safeParse({ userId: randomUUID() }).success).toBe(false);
  });
});
