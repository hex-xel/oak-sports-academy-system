import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { MarkAttendanceRequest } from "@oak/shared";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSession } from "../../src/modules/auth/session.service.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { schedulingFixture } from "../scheduling/helpers.js";
import { attendanceInput, attendanceSnapshot, attendanceSource, ownAttendanceResult, secondAttendanceClass } from "./helpers.js";

const fixture = createSecurityDatabase({ concurrency: true }); let server: AppRuntime;
const base = "/api/v1/admin/attendance/sessions";
const post = (id: string, token: string, input: MarkAttendanceRequest) => request(server.app).post(`${base}/${id}/marks`).set("Authorization", `Bearer ${token}`).send(input);
async function adminToken() { return (await createSession(fixture.actor.id, {}, fixture.runtime)).sessionToken; }

describe("attendance HTTP concurrency, batch invariants and historical-source denial", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => { await fixture.reset(); server = createApp(); });
  afterEach(() => server.close());
  afterAll(async () => { await prisma.$disconnect(); await fixture.close(); });

  it("replays simultaneous same-operation HTTP requests without a second debit or audit", async () => {
    const seed = await attendanceSource(fixture); const token = await adminToken();
    const input = attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }]);
    const responses = await Promise.all([post(seed.session.id, token, input), post(seed.session.id, token, input)]);
    for (const response of responses) { expect(response.status).toBe(200); ownAttendanceResult(fixture, response.body); }
    expect(responses[0]!.body).toEqual(responses[1]!.body);
    const state = await attendanceSnapshot(fixture);
    expect(state.records).toHaveLength(1); expect(state.operations).toHaveLength(1); expect(state.entries).toHaveLength(1); expect(state.audit).toHaveLength(1);
    expect(state.grants.find(row => row.id === seed.aliceGrant.id)?.usedSessions).toBe(1);
  });

  it("permits one winner for simultaneous different intents using the same stale attendance version", async () => {
    const seed = await attendanceSource(fixture); const token = await adminToken();
    const present = attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }]);
    const absent = attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Absent" }]);
    const responses = await Promise.all([post(seed.session.id, token, present), post(seed.session.id, token, absent)]);
    expect(responses.map(row => row.status).sort()).toEqual([200, 409]);
    const winner = responses.find(row => row.status === 200)!; ownAttendanceResult(fixture, winner.body);
    expect(responses.find(row => row.status === 409)?.body.code).toBe("ATTENDANCE_CONFLICT");
    const state = await attendanceSnapshot(fixture);
    expect(state.records[0]?.mark).toBe(winner.body.changes[0].mark.toUpperCase());
    expect(state.grants.find(row => row.id === seed.aliceGrant.id)?.usedSessions).toBe(1);
    expect(state.entries).toHaveLength(1); expect(state.audit).toHaveLength(1);
  });

  it("accepts independent assignments in the same class without an artificial class-version conflict", async () => {
    const seed = await attendanceSource(fixture); const token = await adminToken();
    const inputs = [
      attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }]),
      attendanceInput(fixture, [{ assignmentId: seed.bob.id, expectedAttendanceVersion: 0, mark: "Absent" }]),
    ];
    const responses = await Promise.all(inputs.map(input => post(seed.session.id, token, input)));
    for (const response of responses) { expect(response.status).toBe(200); ownAttendanceResult(fixture, response.body); }
    const detail = await request(server.app).get(`${base}/${seed.session.id}`).set("Authorization", `Bearer ${token}`);
    expect(detail.status).toBe(200); expect(detail.body.session.version).toBe(1);
    expect(detail.body.session.counts).toEqual({ total: 2, present: 1, absent: 1, unmarked: 0 });
    for (const row of detail.body.roster) expect(row.balance).toMatchObject({ usedSessions: 1, remainingSessions: 9, unconsumedReservations: 0 });
  });

  it("rejects the entire batch when one existing row is stale, preserving all paid/history/audit state", async () => {
    const seed = await attendanceSource(fixture); const token = await adminToken();
    const first = await post(seed.session.id, token, attendanceInput(fixture, [{ assignmentId: seed.bob.id, expectedAttendanceVersion: 0, mark: "Absent" }]));
    expect(first.status).toBe(200); ownAttendanceResult(fixture, first.body);
    const before = await attendanceSnapshot(fixture);
    const result = await post(seed.session.id, token, attendanceInput(fixture, [
      { assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" },
      { assignmentId: seed.bob.id, expectedAttendanceVersion: 0, mark: "Present" },
    ]));
    expect(result.status).toBe(409); expect(result.body.code).toBe("ATTENDANCE_CONFLICT");
    expect(await attendanceSnapshot(fixture)).toEqual(before);
  });

  it("conserves used plus unconsumed reservations through a multi-Student correction/reset and old replay", async () => {
    const seed = await attendanceSource(fixture); const token = await adminToken();
    const original = attendanceInput(fixture, [
      { assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" },
      { assignmentId: seed.bob.id, expectedAttendanceVersion: 0, mark: "Absent" },
    ]);
    const first = await post(seed.session.id, token, original); expect(first.status).toBe(200); ownAttendanceResult(fixture, first.body);
    const correction = await post(seed.session.id, token, attendanceInput(fixture, [
      { assignmentId: seed.alice.id, expectedAttendanceVersion: 1, mark: "Absent", correctionReason: "Corrected outcome" },
      { assignmentId: seed.bob.id, expectedAttendanceVersion: 1, mark: "Unmarked", correctionReason: "Reset wrong entry" },
    ]));
    expect(correction.status).toBe(200); ownAttendanceResult(fixture, correction.body);
    expect(correction.body.changes.find((row: { assignmentId: string }) => row.assignmentId === seed.alice.id)).toMatchObject({ debitDelta: 0,
      balance: { usedSessions: 1, remainingSessions: 9, unconsumedReservations: 0 } });
    expect(correction.body.changes.find((row: { assignmentId: string }) => row.assignmentId === seed.bob.id)).toMatchObject({ debitDelta: -1,
      balance: { usedSessions: 0, remainingSessions: 10, unconsumedReservations: 1 } });
    for (const row of correction.body.changes) expect(row.balance.usedSessions + row.balance.unconsumedReservations).toBe(1);
    const before = await attendanceSnapshot(fixture);
    const replay = await post(seed.session.id, token, original);
    expect(replay.status).toBe(200); expect(replay.body).toEqual(first.body);
    expect(await attendanceSnapshot(fixture)).toEqual(before);
    expect(before.entries).toHaveLength(4); expect(before.revisions).toHaveLength(4); expect(before.operations).toHaveLength(2);
  });

  it("marks a started ongoing class and rejects client-supplied cutoff/accounting fields", async () => {
    const seed = await schedulingFixture(fixture, { confirmationAt: new Date(Date.now() - 86_400_000), sessionAt: new Date(Date.now() - 30 * 60_000) });
    const token = await adminToken();
    const input = attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Absent" }]);
    const ongoing = await post(seed.session.id, token, input);
    expect(seed.session.endsAt.getTime()).toBeGreaterThan(Date.now());
    expect(ongoing.status).toBe(200); ownAttendanceResult(fixture, ongoing.body);
    expect(ongoing.body.changes[0]).toMatchObject({ mark: "Absent", debitDelta: 1, balance: { usedSessions: 1, remainingSessions: 9, unconsumedReservations: 0 } });
    const before = await attendanceSnapshot(fixture);
    const forged = await request(server.app).post(`${base}/${seed.session.id}/marks`).set("Authorization", `Bearer ${token}`)
      .send({ ...input, endsAt: new Date(0).toISOString(), changes: [{ ...input.changes[0], entitlementId: seed.bobGrant.id, debit: 1 }] });
    expect(forged.status).toBe(400); expect(forged.body.code).toBe("VALIDATION_ERROR");
    expect(await attendanceSnapshot(fixture)).toEqual(before);
  });

  it("rejects real assignments belonging to another class or released before attendance", async () => {
    const seed = await attendanceSource(fixture); const next = await secondAttendanceClass(fixture, seed); const token = await adminToken();
    await fixture.admin.sessionAssignment.update({ where: { id: seed.bob.id }, data: { state: "RELEASED", version: 2, releasedAt: new Date(), releaseReason: "Synthetic release" } });
    const before = await attendanceSnapshot(fixture);
    for (const assignmentId of [next.assignment.id, seed.bob.id]) {
      const result = await post(seed.session.id, token, attendanceInput(fixture, [{ assignmentId, expectedAttendanceVersion: 0, mark: "Present" }]));
      expect(result.status).toBe(409); expect(result.body.code).toBe("ATTENDANCE_CONFLICT");
    }
    expect(await attendanceSnapshot(fixture)).toEqual(before);
  });

  it("rejects Draft/cancelled classes and an unpublished assignment in a Published class", async () => {
    const seed = await attendanceSource(fixture); const cancelled = await secondAttendanceClass(fixture, seed);
    await fixture.admin.groupTrainingSession.update({ where: { id: cancelled.session.id }, data: {
      state: "CANCELLED", version: 2, cancelledAt: new Date(), cancellationReason: "Synthetic cancellation" } });
    const unpublished = await secondAttendanceClass(fixture, seed, false);
    const draft = await fixture.admin.groupTrainingSession.create({ data: { id: seed.owned("group_training_sessions"),
      ageBandId: seed.band.id, ageBandVersion: 1, coachId: seed.coach.id, areaId: seed.area.id, studentType: "NEW_WHITE_BELT",
      startsAt: seed.session.startsAt, endsAt: seed.session.endsAt, state: "DRAFT",
      displaySnapshot: { coachName: seed.coach.displayName, areaName: seed.area.displayName }, createdById: fixture.actor.id, updatedById: fixture.actor.id } });
    const draftAssignment = await fixture.admin.sessionAssignment.create({ data: { id: seed.owned("session_assignments"), sessionId: draft.id,
      studentId: fixture.alice.id, entitlementId: seed.aliceGrant.id, eligibilitySnapshot: {}, createdById: fixture.actor.id } });
    const token = await adminToken(); const before = await attendanceSnapshot(fixture);
    for (const source of [
      { session: cancelled.session.id, assignment: cancelled.assignment.id, version: 2 },
      { session: unpublished.session.id, assignment: unpublished.assignment.id, version: 1 },
      { session: draft.id, assignment: draftAssignment.id, version: 1 },
    ]) {
      const input = attendanceInput(fixture, [{ assignmentId: source.assignment, expectedAttendanceVersion: 0, mark: "Present" }]);
      const result = await post(source.session, token, { ...input, expectedSessionVersion: source.version });
      expect(result.status).toBe(409); expect(result.body.code).toBe("ATTENDANCE_CONFLICT");
    }
    expect(await attendanceSnapshot(fixture)).toEqual(before);
  });
});
