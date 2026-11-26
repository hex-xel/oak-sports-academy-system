import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "../scheduling/helpers.js";
import { getAdminAttendanceSession, listAdminAttendanceSessions, markAttendance } from "../../src/modules/attendance/attendance.service.js";

const fixture = createSecurityDatabase(); let server: AppRuntime;
const base = "/api/v1/admin/attendance/sessions";
const day = (date: Date) => new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
const history = () => schedulingFixture(fixture, { confirmationAt: new Date(Date.now() - 2 * 86_400_000), sessionAt: new Date(Date.now() - 3 * 3_600_000) });
async function token(userId: string) { return (await createSession(userId, {}, fixture.runtime)).sessionToken; }
async function clone(seed: Awaited<ReturnType<typeof history>>, startsAt: Date, state: "DRAFT" | "PUBLISHED" = "PUBLISHED") {
  return fixture.admin.groupTrainingSession.create({ data: { id: seed.owned("group_training_sessions"),
    ageBandId: seed.band.id, ageBandVersion: 1, coachId: seed.coach.id, areaId: seed.area.id, studentType: "NEW_WHITE_BELT",
    startsAt, endsAt: new Date(startsAt.getTime() + 90 * 60_000), state, publishedAt: state === "PUBLISHED" ? new Date() : null,
    displaySnapshot: { coachName: seed.coach.displayName, areaName: seed.area.displayName }, createdById: fixture.actor.id, updatedById: fixture.actor.id } });
}

describe("mounted Admin attendance bounded reads", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server.close());
  afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("returns explicit Unmarked rows and no private medical/profile/account fields", async () => {
    const seed = await history(); const admin = await token(fixture.actor.id);
    const list = await request(server.app).get(base).query({ date: day(seed.session.startsAt) }).set("Authorization", `Bearer ${admin}`);
    expect(list.status).toBe(200); expect(list.headers["cache-control"]).toBe("no-store");
    expect(list.body.items[0]).toMatchObject({ id: seed.session.id, canMark: true, counts: { total: 2, present: 0, absent: 0, unmarked: 2 } });
    const response = await request(server.app).get(`${base}/${seed.session.id}`).set("Authorization", `Bearer ${admin}`);
    expect(response.status).toBe(200); expect(response.body.roster).toHaveLength(2);
    for (const row of response.body.roster) {
      expect(row).toMatchObject({ mark: "Unmarked", attendanceId: null, attendanceVersion: 0,
        balance: { usedSessions: 0, remainingSessions: 10, unconsumedReservations: 1 } });
      expect(Object.keys(row).sort()).toEqual(["assignmentId", "studentId", "studentName", "entitlementId", "attendanceId", "attendanceVersion", "mark", "balance", "medicalCreditState"].sort());
    }
    expect(await fixture.admin.attendanceRecord.count()).toBe(0);
    expect(await fixture.admin.auditLog.count()).toBe(0);
  });

  it("shows committed marks and the original package's real used/reserved balance", async () => {
    const seed = await history(); const operationId = randomUUID(); fixture.ownAttendanceRecord("attendance_operations", operationId);
    const receipt = await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, seed.session.id, { operationId, expectedSessionVersion: 1, confirmed: true,
      changes: [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Absent" }] }));
    for (const row of receipt.changes) {
      fixture.ownAttendanceRecord("attendance_records", row.attendanceId); fixture.ownAttendanceRecord("attendance_revisions", row.revisionId);
      fixture.ownAttendanceRecord("package_session_entries", row.entryId);
    }
    const detail = await fixture.asUser(fixture.actor.id, tx => getAdminAttendanceSession(tx, seed.session.id));
    expect(detail.session.counts).toEqual({ total: 2, present: 0, absent: 1, unmarked: 1 });
    expect(detail.roster.find(row => row.studentId === fixture.alice.id)).toMatchObject({ mark: "Absent", attendanceVersion: 1,
      entitlementId: seed.aliceGrant.id, balance: { usedSessions: 1, remainingSessions: 9, unconsumedReservations: 0 } });
    expect(detail.roster.find(row => row.studentId === fixture.bob.id)?.mark).toBe("Unmarked");
  });

  it("retains expired paid source evidence after a current profile change", async () => {
    const seed = await schedulingFixture(fixture, { confirmationAt: new Date(Date.now() - 45 * 86_400_000), sessionAt: new Date(Date.now() - 44 * 86_400_000) });
    const enrollment = await fixture.admin.studentEnrollment.findUniqueOrThrow({ where: { userId: fixture.alice.id } });
    await fixture.admin.studentProfile.create({ data: { applicationId: enrollment.applicationId, firstName: "Updated", surname: "Synthetic",
      gender: "female", dateOfBirth: new Date(`${new Date().getUTCFullYear() - 25}-01-01T00:00:00.000Z`), ageAtSubmission: 25,
      mobile: "9171234567", houseAndLot: "Synthetic", barangay: "Synthetic", municipality: "Taguig", province: "Metro Manila", validIdType: "school-id" } });
    const detail = await fixture.asUser(fixture.actor.id, tx => getAdminAttendanceSession(tx, seed.session.id));
    expect(seed.aliceGrant.endsAt.getTime()).toBeLessThan(Date.now());
    expect(detail.roster.find(row => row.studentId === fixture.alice.id)).toMatchObject({ studentName: "Updated Synthetic", entitlementId: seed.aliceGrant.id, mark: "Unmarked" });
  });

  it("paginates equal-start classes deterministically and rejects cross-day/stale/forged cursors", async () => {
    const seed = await history(); await clone(seed, seed.session.startsAt);
    const date = day(seed.session.startsAt);
    const first = await fixture.asUser(fixture.actor.id, tx => listAdminAttendanceSessions(tx, { date, limit: 1 }));
    expect(first.items).toHaveLength(1); expect(first.nextCursor).not.toBeNull();
    const second = await fixture.asUser(fixture.actor.id, tx => listAdminAttendanceSessions(tx, { date, limit: 1, cursor: first.nextCursor }));
    expect(second.items).toHaveLength(1); expect(second.nextCursor).toBeNull();
    expect(second.items[0]!.id > first.items[0]!.id).toBe(true);
    const otherDay = day(new Date(seed.session.startsAt.getTime() + 86_400_000));
    await expect(fixture.asUser(fixture.actor.id, tx => listAdminAttendanceSessions(tx, { date: otherDay, cursor: first.nextCursor }))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(fixture.asUser(fixture.actor.id, tx => listAdminAttendanceSessions(tx, { date, cursor: "not-a-cursor" }))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const decoded = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8")) as { date: string; id: string; startsAt: string };
    decoded.startsAt = new Date(Date.parse(decoded.startsAt) + 1).toISOString();
    await expect(fixture.asUser(fixture.actor.id, tx => listAdminAttendanceSessions(tx, { date, cursor: Buffer.from(JSON.stringify(decoded)).toString("base64url") }))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
  });

  it("uses Manila start-date boundaries and excludes Draft/cancelled classes", async () => {
    const seed = await history(); const date = day(seed.session.startsAt); const begins = Date.parse(`${date}T00:00:00+08:00`);
    const midnight = await clone(seed, new Date(begins)); const next = await clone(seed, new Date(begins + 86_400_000));
    const draft = await clone(seed, new Date(begins + 3_600_000), "DRAFT");
    const cancelled = await clone(seed, new Date(begins + 2 * 3_600_000));
    await fixture.admin.groupTrainingSession.update({ where: { id: cancelled.id }, data: { state: "CANCELLED", version: 2, cancelledAt: new Date(), cancellationReason: "Synthetic cancellation" } });
    const page = await fixture.asUser(fixture.actor.id, tx => listAdminAttendanceSessions(tx, { date }));
    expect(page.items.map(row => row.id)).toContain(midnight.id);
    for (const id of [next.id, draft.id, cancelled.id]) expect(page.items.map(row => row.id)).not.toContain(id);
    await expect(fixture.asUser(fixture.actor.id, tx => getAdminAttendanceSession(tx, draft.id))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(fixture.asUser(fixture.actor.id, tx => getAdminAttendanceSession(tx, cancelled.id))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
  });

  it("opens summary and roster at the recorded start, including ongoing classes", async () => {
    const seed = await schedulingFixture(fixture, { confirmationAt: new Date(Date.now() - 86_400_000), sessionAt: new Date(Date.now() - 30 * 60_000) });
    expect(seed.session.endsAt.getTime()).toBeGreaterThan(Date.now());
    const bounds = await fixture.admin.$queryRaw<Array<{ before: boolean; at: boolean; after: boolean }>>`
      SELECT (public.oak_attendance_session_summary(s,s."startsAt"-INTERVAL '1 millisecond')->>'canMark')::boolean AS "before",
        (public.oak_attendance_session_summary(s,s."startsAt")->>'canMark')::boolean AS "at",
        (public.oak_attendance_session_summary(s,s."startsAt"+INTERVAL '1 millisecond')->>'canMark')::boolean AS "after"
      FROM public.group_training_sessions s WHERE s.id=${seed.session.id}::uuid`;
    expect(bounds).toEqual([{ before: false, at: true, after: true }]);
    const list = await fixture.asUser(fixture.actor.id, tx => listAdminAttendanceSessions(tx, { date: day(seed.session.startsAt) }));
    expect(list.items.find(row => row.id === seed.session.id)?.canMark).toBe(true);
    const roster = await fixture.asUser(fixture.actor.id, tx => getAdminAttendanceSession(tx, seed.session.id));
    expect(roster.roster).toHaveLength(2);
    expect(roster.roster.every(row => row.mark === "Unmarked")).toBe(true);
    expect(await fixture.admin.attendanceRecord.count()).toBe(0);
  });

  it("lists future classes as read-only, closes early rosters, and omits released assignments", async () => {
    const seed = await history(); const future = await clone(seed, new Date(Date.now() + 3_600_000));
    const page = await fixture.asUser(fixture.actor.id, tx => listAdminAttendanceSessions(tx, { date: day(future.startsAt) }));
    expect(page.items.find(row => row.id === future.id)?.canMark).toBe(false);
    await expect(fixture.asUser(fixture.actor.id, tx => getAdminAttendanceSession(tx, future.id))).rejects.toMatchObject({ code: "ATTENDANCE_NOT_STARTED" });
    await fixture.admin.sessionAssignment.update({ where: { id: seed.bob.id }, data: { state: "RELEASED", version: 2, releasedAt: new Date(), releaseReason: "Synthetic release" } });
    const detail = await fixture.asUser(fixture.actor.id, tx => getAdminAttendanceSession(tx, seed.session.id));
    expect(detail.roster.map(row => row.studentId)).toEqual([fixture.alice.id]);
  });

  it("enforces HTTP permissions and strict query bounds", async () => {
    const seed = await history(); const admin = await token(fixture.actor.id); const student = await token(fixture.alice.id);
    expect((await request(server.app).get(base).query({ date: day(seed.session.startsAt) })).status).toBe(401);
    expect((await request(server.app).get(`${base}/${seed.session.id}`).set("Authorization", `Bearer ${student}`)).status).toBe(403);
    await expect(fixture.asUser(fixture.alice.id, tx => getAdminAttendanceSession(tx, seed.session.id))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.runtime.$queryRaw`SELECT * FROM public.oak_attendance_session(${seed.session.id}::uuid)`).rejects.toThrow();
    for (const query of [{ date: "2026-02-30" }, { date: "0000-01-01" }, { date: day(seed.session.startsAt), limit: 51 },
      { date: day(seed.session.startsAt), studentId: fixture.bob.id }]) {
      expect((await request(server.app).get(base).query(query).set("Authorization", `Bearer ${admin}`)).status).toBe(400);
    }
    expect((await request(server.app).get(`${base}/${seed.session.id}?userId=${fixture.bob.id}`).set("Authorization", `Bearer ${admin}`)).status).toBe(400);
  });

  it("renews only successful explicit refresh and keeps empty days a normal result", async () => {
    const seed = await history(); const admin = await token(fixture.actor.id);
    // Keep simulated inactivity after creation, as required by sessions_idle_bounds.
    await fixture.admin.$executeRaw`UPDATE public.sessions SET
      "createdAt"=(statement_timestamp() AT TIME ZONE 'UTC')-INTERVAL '2 minutes',
      "lastActivityAt"=(statement_timestamp() AT TIME ZONE 'UTC')-INTERVAL '1 minute',
      "idleExpiresAt"=(statement_timestamp() AT TIME ZONE 'UTC')+INTERVAL '5 minutes'
      WHERE "userId"=${fixture.actor.id}::uuid`;
    const sessions = () => fixture.admin.session.findMany({ where: { userId: fixture.actor.id }, orderBy: { id: "asc" } });
    const before = await sessions();
    const emptyDate = day(new Date(seed.session.startsAt.getTime() - 3 * 86_400_000));
    const empty = await request(server.app).get(base).query({ date: emptyDate }).set("Authorization", `Bearer ${admin}`);
    expect(empty.status).toBe(200); expect(empty.body.items).toEqual([]); expect(empty.body.nextCursor).toBeNull();
    expect(await sessions()).toEqual(before);
    const failed = await request(server.app).get(base).query({ date: emptyDate, activity: "interactive", userId: fixture.bob.id }).set("Authorization", `Bearer ${admin}`);
    expect(failed.status).toBe(400); expect(await sessions()).toEqual(before);
    const refresh = await request(server.app).get(base).query({ date: emptyDate, activity: "interactive" }).set("Authorization", `Bearer ${admin}`);
    expect(refresh.status).toBe(200);
    const after = await sessions();
    expect(after.some((row, index) => row.idleExpiresAt.getTime() > before[index]!.idleExpiresAt.getTime())).toBe(true);
  });
});
