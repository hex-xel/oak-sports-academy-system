import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";
import { renewalFoundationFixture } from "./renewal-foundation.helpers.js";
import { medicalRedemptionFixture } from "./medical-redemption-foundation.helpers.js";
import { attendanceSource } from "../attendance/helpers.js";
import { getStudentHome } from "../../src/modules/student-home/student-home.service.js";
import { getOwnAttendanceSummary, listOwnAttendance } from "../../src/modules/attendance/student-attendance.service.js";
import { getAdminAttendanceSession } from "../../src/modules/attendance/attendance.service.js";
import { listOwnSchedule } from "../../src/modules/scheduling/student-schedule.service.js";

const fixture = createSecurityDatabase(); const helpers = renewalFoundationFixture(fixture);
const medical = medicalRedemptionFixture(fixture);
const day = (value: Date) => new Date(value.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
const home = (userId: string) => fixture.asUser(userId, async tx => getStudentHome(tx, await tx.user.findUniqueOrThrow({ where: { id: userId } })));

describe("own current package versus assignment-bound historical reads", () => {
  beforeAll(() => fixture.connect()); beforeEach(() => fixture.reset()); afterAll(() => fixture.close());

  it("returns no fabricated package and refuses Admin access to the own-only SQL projection", async () => {
    expect((await home(fixture.alice.id)).trainingPackage.availability).toBe("not-recorded");
    await expect(fixture.asUser(fixture.actor.id, tx => tx.$queryRaw`SELECT public.oak_current_paid_package()`)).rejects.toThrow();
    await expect(fixture.runtime.$queryRaw`SELECT public.oak_current_paid_package()`).rejects.toThrow();
  });

  it("keeps first confirmed terms current while a renewal is only Pending", async () => {
    const source = await helpers.source();
    await fixture.admin.$transaction(async tx => { const quote = await helpers.quote(tx, source); await helpers.claim(tx, quote); });
    const value = await home(source.userId);
    expect(value.trainingPackage).toMatchObject({ value: { id: source.grantId, offerCode: "MODULE_1_GROUP", amountDueCentavos: 649900 } });
    expect(value.sessionBalance).toMatchObject({ value: { total: 10, used: 0, remaining: 10 } });
    expect((await home(fixture.bob.id)).trainingPackage.availability).toBe("not-recorded");
  });

  it("follows the confirmed pointer and renewal checkout without rewriting original assignments or balances", async () => {
    const seed = await attendanceSource(fixture); const source = await helpers.sourceForGrant(seed.aliceGrant.id);
    let successor = "";
    await fixture.admin.$transaction(async tx => {
      const credit = await medical.availableCredit(tx, seed); const quote = await helpers.quote(tx, source);
      const payment = await helpers.claim(tx, quote); const activation = await helpers.activate(tx, source, quote, payment, 1);
      await medical.redeem(tx, credit, activation, source.enrollmentId); successor = activation.next;
    });
    const audits = await fixture.admin.auditLog.count();
    const value = await home(source.userId);
    expect(value.trainingPackage).toMatchObject({ value: { id: successor, offerCode: "MODULE_1_GROUP_RENEWAL",
      amountDueCentavos: 399900, includesUniform: false, frequency: 3, availability: "weekend" } });
    expect(value.sessionBalance).toMatchObject({ value: { packageId: successor, total: 11, used: 0, remaining: 11 } });
    expect((await home(fixture.bob.id)).sessionBalance).toMatchObject({ value: { packageId: seed.bobGrant.id, total: 10 } });
    const range = { from: day(seed.session.startsAt), to: day(seed.session.startsAt) };
    const summary = await fixture.asUser(source.userId, tx => getOwnAttendanceSummary(tx, range));
    expect(summary.balance).toEqual({ totalSessions: 11, usedSessions: 0, remainingSessions: 11, unconsumedReservations: 0 });
    expect(summary.availableMedicalCredits).toBe(0); expect(summary.absent).toBe(1);
    const history = await fixture.asUser(source.userId, tx => listOwnAttendance(tx, range));
    expect(history.items.some(row => row.assignmentId === seed.alice.id && row.mark === "Absent")).toBe(true);
    const roster = await fixture.asUser(fixture.actor.id, tx => getAdminAttendanceSession(tx, seed.session.id));
    expect(roster.roster.find(row => row.studentId === source.userId)).toMatchObject({ entitlementId: source.grantId, balance: { totalSessions: 10 } });
    const schedule = await fixture.asUser(source.userId, tx => listOwnSchedule(tx, range));
    expect(schedule.items.some(row => row.assignmentId === seed.alice.id)).toBe(true);
    expect((await fixture.admin.sessionAssignment.findUniqueOrThrow({ where: { id: seed.alice.id } })).entitlementId).toBe(source.grantId);
    expect((await fixture.admin.packageEntitlement.findUniqueOrThrow({ where: { id: source.grantId } })).totalSessions).toBe(10);
    expect(await fixture.admin.auditLog.count()).toBe(audits);
  });
});
