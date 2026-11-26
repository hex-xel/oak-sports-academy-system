import { describe, expect, it, vi } from "vitest";
import { runEnrollmentReminderBatch } from "../../src/modules/notifications/enrollment-reminder.worker.js";

const delivery = { delivery_id: "synthetic-delivery", claim_id: "synthetic-lease",
  recipient: "student@example.test", deadline: new Date("2026-11-23T02:00:00.000Z") };

describe("enrollment reminder worker", () => {
  it("records accepted delivery with the same provider key across leases", async () => {
    const send = vi.fn(async () => ({ providerId: "accepted" }));
    const record = vi.fn(async () => true);
    const claim = vi.fn().mockResolvedValueOnce(delivery)
      .mockResolvedValueOnce({ ...delivery, claim_id: "different-lease" }).mockResolvedValue(undefined);
    expect(await runEnrollmentReminderBatch({ claim, record }, send)).toEqual({ accepted: 2, failed: 0, stale: 0 });
    expect(send).toHaveBeenNthCalledWith(1, expect.objectContaining({
      idempotencyKey: "oak-enrollment-reminder/synthetic-delivery", text: expect.stringContaining("Manila time"),
    }));
    expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({ idempotencyKey: "oak-enrollment-reminder/synthetic-delivery" }));
  });

  it("records rejection and bounds attempted work even if more records exist", async () => {
    const claim = vi.fn(async () => delivery);
    const record = vi.fn(async () => true);
    const send = vi.fn(async () => { throw new Error("Synthetic provider failure"); });
    expect(await runEnrollmentReminderBatch({ claim, record }, send)).toEqual({ accepted: 0, failed: 10, stale: 0 });
    expect(record).toHaveBeenCalledWith(delivery, null);
    expect(claim).toHaveBeenCalledTimes(10);
  });
});
