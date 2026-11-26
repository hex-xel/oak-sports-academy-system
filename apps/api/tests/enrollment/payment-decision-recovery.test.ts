import { describe, expect, it, vi } from "vitest";
import type { AdminPaymentDetail } from "@oak/shared";
import { readRecordedPaymentDecision } from "../../../web/src/lib/payment-decision-recovery.js";

const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const record = (status: "Pending" | "Confirmed" | "Rejected", version: number, target = id) =>
  ({ payment: { id: target, status, version } }) as AdminPaymentDetail;
describe("read-only recovery after an uncertain payment decision response", () => {
  it.each(["Confirmed", "Rejected"] as const)("recovers the authoritative %s record using one read", async status => {
    const value = record(status, 2); const read = vi.fn().mockResolvedValue(value);
    expect(await readRecordedPaymentDecision(id, 1, read)).toBe(value); expect(read).toHaveBeenCalledTimes(1);
  });
  it("does not claim success for Pending, stale or unrelated records", async () => {
    for (const value of [record("Pending", 1), record("Confirmed", 1), record("Confirmed", 2, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")]) {
      const read = vi.fn().mockResolvedValue(value);
      expect(await readRecordedPaymentDecision(id, 1, read)).toBeNull(); expect(read).toHaveBeenCalledTimes(1);
    }
  });
  it("propagates a failed read without retrying or inventing a saved decision", async () => {
    const failure = new Error("synthetic unavailable"); const read = vi.fn().mockRejectedValue(failure);
    await expect(readRecordedPaymentDecision(id, 1, read)).rejects.toBe(failure); expect(read).toHaveBeenCalledTimes(1);
  });
});
