import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { markAttendance } from "../../src/modules/attendance/attendance.service.js";
import { attendanceInput, attendanceSnapshot, attendanceSource, ownAttendanceResult, secondAttendanceClass } from "./helpers.js";

const fixture = createSecurityDatabase({ concurrency: true });

describe("attendance adversarial transactions and shared package concurrency", () => {
  beforeAll(() => fixture.connect());
  beforeEach(() => fixture.reset());
  afterAll(() => fixture.close());

  it("reconciles every journal/current/package projection across repeated corrections without touching paid sources or weekly seats", async () => {
    const seed = await attendanceSource(fixture); const next = await secondAttendanceClass(fixture, seed);
    const sources = async () => {
      const [payments, checkouts, enrollments, grants] = await Promise.all([
        fixture.admin.enrollmentPayment.findMany({ orderBy: { id: "asc" } }), fixture.admin.enrollmentCheckout.findMany({ orderBy: { id: "asc" } }),
        fixture.admin.studentEnrollment.findMany({ orderBy: { id: "asc" } }), fixture.admin.packageEntitlement.findMany({ orderBy: { id: "asc" } }),
      ]); return { payments, checkouts, enrollments, grants: grants.map(({ usedSessions: _used, ...paid }) => paid) };
    };
    const before = await sources(); const seats = await fixture.admin.sessionAssignment.findMany({ orderBy: { id: "asc" } });
    const slots = [{ sessionId: seed.session.id, assignmentId: seed.alice.id }, { sessionId: next.session.id, assignmentId: next.assignment.id }];
    const versions = new Map<string, number>();
    for (const mark of ["Present", "Absent", "Unmarked", "Absent", "Present", "Unmarked"] as const) for (const slot of slots) {
      const version = versions.get(slot.assignmentId) ?? 0;
      const input = attendanceInput(fixture, [{ assignmentId: slot.assignmentId, expectedAttendanceVersion: version, mark,
        ...(version ? { correctionReason: "Synthetic reconciliation correction" } : {}) }]);
      const receipt = ownAttendanceResult(fixture, await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, slot.sessionId, input)));
      versions.set(slot.assignmentId, version + 1);
      const [grant, entries, records, revisions] = await Promise.all([
        fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: seed.aliceGrant.id } }),
        fixture.admin.packageSessionEntry.findMany({ where: { entitlementId: seed.aliceGrant.id } }),
        fixture.admin.attendanceRecord.findMany({ where: { entitlementId: seed.aliceGrant.id } }),
        fixture.admin.attendanceRevision.findMany({ where: { entitlementId: seed.aliceGrant.id } }),
      ]);
      const used = records.reduce((sum, row) => sum + row.debit, 0);
      expect(grant.usedSessions).toBe(used); expect(entries.reduce((sum, row) => sum + row.delta, 0)).toBe(used);
      expect(receipt.changes[0]!.balance).toEqual({ totalSessions: 10, usedSessions: used, remainingSessions: 10 - used, unconsumedReservations: 2 - used });
      for (const row of records) {
        expect(entries.filter(item => item.attendanceId === row.id).reduce((sum, item) => sum + item.delta, 0)).toBe(row.debit);
        expect(Math.max(...revisions.filter(item => item.attendanceId === row.id).map(item => item.version))).toBe(row.version);
        expect(row.debit).toBe(Number(row.mark !== "UNMARKED"));
      }
      expect(await sources()).toEqual(before); expect(await fixture.admin.sessionAssignment.findMany({ orderBy: { id: "asc" } })).toEqual(seats);
    }
    expect(await fixture.admin.attendanceRecord.count({ where: { studentId: fixture.bob.id } })).toBe(0);
    expect(await fixture.admin.packageSessionEntry.count()).toBe(12);
  });

  it("serializes concurrent ended classes sharing one package without losing a debit or reservation", async () => {
    const seed = await attendanceSource(fixture); const next = await secondAttendanceClass(fixture, seed);
    const requests = [
      { session: seed.session.id, input: attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }]) },
      { session: next.session.id, input: attendanceInput(fixture, [{ assignmentId: next.assignment.id, expectedAttendanceVersion: 0, mark: "Absent" }]) },
    ];
    const receipts = await Promise.all(requests.map(async item => ownAttendanceResult(fixture,
      await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, item.session, item.input)))));
    expect(receipts.map(row => row.changes[0]!.balance.usedSessions).sort()).toEqual([1, 2]);
    expect(receipts.map(row => row.changes[0]!.balance.unconsumedReservations).sort()).toEqual([0, 1]);
    const state = await attendanceSnapshot(fixture);
    expect(state.grants.find(row => row.id === seed.aliceGrant.id)?.usedSessions).toBe(2);
    expect(state.entries.reduce((total, row) => total + row.delta, 0)).toBe(2);
    expect(state.operations).toHaveLength(2); expect(state.audit).toHaveLength(2);
    expect(await fixture.admin.sessionAssignment.count({ where: { studentId: fixture.alice.id } })).toBe(2);
  });

  it("allows only one target when a concurrent operation ID is reused across two classes", async () => {
    const seed = await attendanceSource(fixture); const next = await secondAttendanceClass(fixture, seed);
    const first = attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }]);
    const second = attendanceInput(fixture, [{ assignmentId: next.assignment.id, expectedAttendanceVersion: 0, mark: "Present" }], first.operationId);
    const outcomes = await Promise.allSettled([
      fixture.asUser(fixture.actor.id, tx => markAttendance(tx, seed.session.id, first)).then(row => ownAttendanceResult(fixture, row)),
      fixture.asUser(fixture.actor.id, tx => markAttendance(tx, next.session.id, second)).then(row => ownAttendanceResult(fixture, row)),
    ]);
    expect(outcomes.filter(row => row.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find(row => row.status === "rejected");
    expect(rejected?.status === "rejected" ? rejected.reason : null).toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    const state = await attendanceSnapshot(fixture);
    expect(state.operations).toHaveLength(1); expect(state.records).toHaveLength(1); expect(state.entries).toHaveLength(1);
    expect(state.grants.find(row => row.id === seed.aliceGrant.id)?.usedSessions).toBe(1);
  });

  it("rolls back a mid-writer FK failure and leaves the same operation available for a safe original retry", async () => {
    const seed = await attendanceSource(fixture);
    const input = attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }]);
    const before = await attendanceSnapshot(fixture);
    // The existing receipt FK is normally deferred. Making it immediate only in
    // this transaction forces failure after current-row insertion, before receipt
    // creation. No schema change or persistent fault-injection trigger is needed.
    await expect(fixture.asUser(fixture.actor.id, async tx => {
      await tx.$executeRaw`SET CONSTRAINTS attendance_revision_operation_actor IMMEDIATE`;
      return markAttendance(tx, seed.session.id, input);
    })).rejects.toMatchObject({ code: "P2010", meta: { code: "23503" } });
    expect(await attendanceSnapshot(fixture)).toEqual(before);
    const receipt = ownAttendanceResult(fixture, await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, seed.session.id, input)));
    expect(receipt.changes[0]?.balance.usedSessions).toBe(1);
  });

  it("rolls back completed writer effects when the containing verified transaction fails before commit", async () => {
    const seed = await attendanceSource(fixture);
    const input = attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Absent" }]);
    const before = await attendanceSnapshot(fixture);
    await expect(fixture.asUser(fixture.actor.id, async tx => {
      await markAttendance(tx, seed.session.id, input);
      throw new Error("Synthetic rollback after accounting");
    })).rejects.toThrow("Synthetic rollback after accounting");
    expect(await attendanceSnapshot(fixture)).toEqual(before);
  });

  it("rejects a real foreign-class assignment, stale class version and forged package selection without writes", async () => {
    const seed = await attendanceSource(fixture); const next = await secondAttendanceClass(fixture, seed);
    const before = await attendanceSnapshot(fixture);
    const foreign = attendanceInput(fixture, [{ assignmentId: next.assignment.id, expectedAttendanceVersion: 0, mark: "Present" }]);
    await expect(fixture.asUser(fixture.actor.id, tx => markAttendance(tx, seed.session.id, foreign))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    const own = attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }]);
    await expect(fixture.asUser(fixture.alice.id, tx => markAttendance(tx, seed.session.id, own))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(fixture.asUser(fixture.actor.id, tx => markAttendance(tx, seed.session.id, { ...own, expectedSessionVersion: 2 }))).rejects.toMatchObject({ code: "ATTENDANCE_CONFLICT" });
    await expect(fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`SELECT * FROM public.oak_attendance_mark(${seed.session.id}::uuid,
      ${JSON.stringify({ ...own, changes: [{ ...own.changes[0], entitlementId: seed.bobGrant.id }] })}::jsonb)`)).resolves.toEqual([{ outcome: "INVALID", receipt: null }]);
    expect(await attendanceSnapshot(fixture)).toEqual(before);
  });

  it("blocks direct runtime cache/journal/history edits even inside a verified Admin context", async () => {
    const seed = await attendanceSource(fixture);
    const input = attendanceInput(fixture, [{ assignmentId: seed.alice.id, expectedAttendanceVersion: 0, mark: "Present" }]);
    const receipt = ownAttendanceResult(fixture, await fixture.asUser(fixture.actor.id, tx => markAttendance(tx, seed.session.id, input)));
    const before = await attendanceSnapshot(fixture);
    await expect(fixture.asUser(fixture.actor.id, tx => tx.packageEntitlement.update({ where: { id: seed.aliceGrant.id }, data: { usedSessions: 0 } }))).rejects.toThrow();
    await expect(fixture.asUser(fixture.actor.id, tx => tx.attendanceRecord.update({ where: { id: receipt.changes[0]!.attendanceId },
      data: { mark: "UNMARKED", debit: 0, version: 2, absenceEpisodeId: null } }))).rejects.toThrow();
    await expect(fixture.asUser(fixture.actor.id, tx => tx.packageSessionEntry.deleteMany())).rejects.toThrow();
    await expect(fixture.asUser(fixture.actor.id, tx => tx.attendanceRevision.updateMany({ data: { correctionReason: "Forged" } }))).rejects.toThrow();
    expect(await attendanceSnapshot(fixture)).toEqual(before);
  });
});
