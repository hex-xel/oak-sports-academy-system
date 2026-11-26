import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { recommendWeeklySchedule } from "../../src/modules/scheduling/recommendation.service.js";

const studentId = "abcdefab-0000-4000-8000-000000000001";
const slot = (index: number) => ({ id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  version: 1, fixed: false, weight: 2, startsAt: `2026-11-16T0${index}:00:00.000Z`, endsAt: `2026-11-16T0${index + 1}:00:00.000Z`,
  trainingKind: "module-1-group", program: null, coachName: "Synthetic Coach", areaName: "Synthetic Area" });
const data = () => ({ studentId, weekStart: "2026-11-16", targetCount: 2, retrievedAt: "2026-11-15T00:00:00.000Z", slots: [slot(1), slot(2)] });
function transaction(details: unknown) {
  const query = vi.fn().mockResolvedValueOnce([{ role: "ADMIN" }]).mockResolvedValueOnce([{ outcome: "OK", details }]);
  return { tx: { $queryRaw: query } as unknown as Prisma.TransactionClient, query };
}
describe("recommendation service source integrity boundary", () => {
  it.each([
    { studentId: "00000000-0000-4000-8000-000000000099" }, { weekStart: "2026-11-23" },
    { slots: [slot(1), slot(1)] }, { slots: [{ ...slot(1), id: studentId }, { ...slot(2), id: studentId.toUpperCase() }] },
    { slots: [{ ...slot(1), weight: 3 }, slot(2)] }, { slots: [{ ...slot(1), endsAt: slot(1).startsAt }] },
    { slots: [{ ...slot(1), entitlementId: studentId }] }, { targetCount: 4 }, { retrievedAt: "invalid" },
  ])("refuses malformed, mismatched or duplicate DB-projected inputs %j", async change => {
    const { tx, query } = transaction({ ...data(), ...change });
    await expect(recommendWeeklySchedule(tx, { studentId, weekStart: "2026-11-16" })).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect(query).toHaveBeenCalledTimes(2);
  });
  it("returns exact three with neutral weights while preserving DB versions and fixed assignments", async () => {
    const details = { ...data(), targetCount: 3, slots: [{ ...slot(1), fixed: true, version: 7 }, slot(2), slot(3)] };
    const { tx } = transaction(details);
    const result = await recommendWeeklySchedule(tx, { studentId, weekStart: "2026-11-16" });
    expect(result).toMatchObject({ targetCount: 3, totalScore: 6, selections: [
      { sessionId: slot(1).id, fixed: true, version: 7 }, { sessionId: slot(2).id, fixed: false }, { sessionId: slot(3).id, fixed: false },
    ] });
  });
  it("refuses oversized projected input rather than solving a truncated subset", async () => {
    const { tx } = transaction({ ...data(), slots: Array.from({ length: 5001 }, () => slot(1)) });
    await expect(recommendWeeklySchedule(tx, { studentId, weekStart: "2026-11-16" })).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });
});
