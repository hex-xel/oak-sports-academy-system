import type { Prisma } from "@prisma/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isTrialDateAllowed, manilaCalendar } from "@oak/shared";
import { scheduleTrial } from "../../src/modules/assessment/assessment.service.js";

afterEach(() => vi.useRealTimers());

describe("trial date boundary in Asia/Manila", () => {
  it("formats date/time input values without shifting an existing Manila trial to UTC", () => {
    expect(manilaCalendar(new Date("2026-11-08T16:00:00Z"))).toEqual({ date: "2026-11-09", time: "00:00" });
    expect(manilaCalendar(new Date("2026-11-09T01:15:00Z"))).toEqual({ date: "2026-11-09", time: "09:15" });
  });
  it("rejects yesterday and allows today/future even when UTC is still yesterday", () => {
    const now = new Date("2026-11-08T16:05:00Z");
    expect(isTrialDateAllowed(new Date("2026-11-08T15:59:59Z"), now)).toBe(false);
    expect(isTrialDateAllowed(new Date("2026-11-08T16:00:00Z"), now)).toBe(true);
    expect(isTrialDateAllowed(new Date("2026-11-09T16:00:00Z"), now)).toBe(true);
    expect(isTrialDateAllowed(new Date("invalid"), now)).toBe(false);
  });
  it("rejects forged past-day scheduling before SQL/audit/delivery work", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-09T07:00:00Z"));
    const raw = vi.fn();
    const tx = { $queryRaw: raw } as unknown as Prisma.TransactionClient;
    await expect(scheduleTrial(tx, "00000000-0000-4000-8000-000000000001", {
      operationId: "00000000-0000-4000-8000-000000000002", version: 1, confirmed: true, timezone: "Asia/Manila", capacity: 10,
      startsAt: "2026-11-08T15:59:59.000Z", endsAt: "2026-11-08T16:59:59.000Z",
    }, "00000000-0000-4000-8000-000000000003")).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(raw).not.toHaveBeenCalled();
  });
  it("allows an earlier time today because this request only restricts calendar days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-09T07:00:00Z"));
    const reachedSql = new Error("Synthetic SQL boundary reached");
    const raw = vi.fn().mockRejectedValue(reachedSql);
    await expect(scheduleTrial({ $queryRaw: raw } as unknown as Prisma.TransactionClient,
      "00000000-0000-4000-8000-000000000001", {
        operationId: "00000000-0000-4000-8000-000000000002", version: 1, confirmed: true, timezone: "Asia/Manila", capacity: 10,
        startsAt: "2026-11-08T16:00:00.000Z", endsAt: "2026-11-08T17:00:00.000Z",
      }, "00000000-0000-4000-8000-000000000003")).rejects.toBe(reachedSql);
    expect(raw).toHaveBeenCalledTimes(1);
  });
});
