import { describe, expect, it } from "vitest";
import { canCompleteModule, canReverseModule, renewalEligibility, renewalMonthEnd, renewalProduct,
  renewalQuoteProgressMatches, renewalSessionTotals } from "../../src/modules/enrollment/renewal.rules.js";

describe("Group renewal pure academy rules", () => {
  it.each([
    ["2026-01-31T01:30:00.123Z", "2026-02-28T01:30:00.123Z"],
    ["2028-01-31T01:30:00.000Z", "2028-02-29T01:30:00.000Z"],
    ["2026-12-31T15:59:00.000Z", "2027-01-31T15:59:00.000Z"],
    // UTC Jan 30 evening is Manila Jan 31: clamp by Manila date, not UTC date.
    ["2026-01-30T16:30:00.000Z", "2026-02-27T16:30:00.000Z"],
    ["2026-11-09T05:00:00.000Z", "2026-12-09T05:00:00.000Z"],
  ])("keeps Manila wall time and clamps one calendar month: %s", (start, expected) => {
    expect(renewalMonthEnd(start)).toBe(expected);
  });
  it.each(["invalid", "2026-02-30T00:00:00.000Z", "2026-11-09", "2026-11-09T08:00:00+08:00", "9998-12-31T00:00:00.000Z"])("refuses noncanonical or out-of-range instants %s", value => {
    expect(() => renewalMonthEnd(value)).toThrow(RangeError);
  });
  it("accepts uncapped credit counts within checked storage bounds and rejects overflow", () => {
    expect(renewalSessionTotals(0).totalSessions).toBe(10);
    expect(renewalSessionTotals(25)).toEqual({ baseSessions: 10, redeemedMedicalSessions: 25, totalSessions: 35 });
    expect(renewalSessionTotals(2_147_483_637).totalSessions).toBe(2_147_483_647);
    for (const count of [-1, 0.5, NaN, Infinity, 2_147_483_638]) expect(() => renewalSessionTotals(count)).toThrow(RangeError);
  });
  it("opens at exact expiry OR exhaustion, including variable-credit totals", () => {
    const now = "2026-11-14T00:00:00.000Z";
    const pkg = { endsAt: now, totalSessions: 12, usedSessions: 10 };
    expect(renewalEligibility(pkg, "2026-11-13T23:59:59.999Z")).toEqual({ eligible: false, reason: "TooEarly" });
    expect(renewalEligibility(pkg, now)).toEqual({ eligible: true, reason: "Expired" });
    expect(renewalEligibility({ ...pkg, usedSessions: 12 }, "2026-11-13T23:59:59.999Z").reason).toBe("Exhausted");
    expect(renewalEligibility({ ...pkg, usedSessions: 12 }, now).reason).toBe("ExpiredAndExhausted");
    expect(renewalEligibility(null, now)).toEqual({ eligible: false, reason: "NoPackage" });
    expect(() => renewalEligibility({ ...pkg, usedSessions: 13 }, now)).toThrow(RangeError);
  });
  it("repeats Module 1 until assessed, then continues Module 2 without Module 3", () => {
    const student = { studentType: "newly-white-belt" as const, module1Complete: false, module2Complete: false };
    expect(renewalProduct(student).module).toBe(1);
    expect(renewalProduct({ ...student, module1Complete: true }).module).toBe(2);
    expect(renewalProduct({ ...student, module1Complete: true, module2Complete: true }).module).toBe(2);
    expect(() => renewalProduct({ ...student, module2Complete: true })).toThrow(RangeError);
    expect(() => renewalProduct({ ...student, program: "mixed" })).toThrow(RangeError);
    expect(renewalProduct({ ...student, studentType: "experienced", program: "poomsae" })).toMatchObject({ module: null, program: "poomsae" });
    expect(() => renewalProduct({ ...student, studentType: "experienced" })).toThrow(RangeError);
  });
  it("requires explicit assessed completion with applicable paid history and module order", () => {
    const source = { studentType: "newly-white-belt" as const, module: 1 as const, hasPaidTraining: true, alreadyComplete: false, module1Complete: false };
    expect(canCompleteModule(source)).toBe(true);
    expect(canCompleteModule({ ...source, hasPaidTraining: false })).toBe(false);
    expect(canCompleteModule({ ...source, alreadyComplete: true })).toBe(false);
    expect(canCompleteModule({ ...source, studentType: "experienced" })).toBe(false);
    expect(canCompleteModule({ ...source, module: 2 })).toBe(false);
    expect(canCompleteModule({ ...source, module: 2, module1Complete: true })).toBe(true);
  });
  it("blocks dependent Pending, Confirmed and completed-module reversals", () => {
    const clear = { hasDependentPending: false, hasDependentConfirmed: false, hasCompletedDependentModule: false };
    expect(canReverseModule(clear)).toBe(true);
    expect(canReverseModule({ ...clear, hasDependentPending: true })).toBe(false);
    expect(canReverseModule({ ...clear, hasDependentConfirmed: true })).toBe(false);
    expect(canReverseModule({ ...clear, hasCompletedDependentModule: true })).toBe(false);
  });
  it("requires requote before submission but honors a validated submitted Pending snapshot", () => {
    expect(renewalQuoteProgressMatches(1, 1, false)).toBe(true);
    expect(renewalQuoteProgressMatches(1, 2, false)).toBe(false);
    expect(renewalQuoteProgressMatches(1, 2, true)).toBe(true);
    expect(() => renewalQuoteProgressMatches(0, 2, true)).toThrow(RangeError);
  });
});
