import { describe, expect, it } from "vitest";
import { scheduleTrialSchema } from "../../src/modules/assessment/assessment.schemas.js";

const schedule = {
  operationId: "d15dfaed-5881-4efb-b013-32b32b8a8b5f",
  startsAt: "2026-11-26T01:00:00.000Z",
  endsAt: "2026-11-26T02:30:00.000Z",
  timezone: "Asia/Manila",
  capacity: 10,
  version: 1,
  confirmed: true,
};

describe("trial capacity boundary", () => {
  it.each([1, 2, 10])("accepts capacity %s without a three-applicant minimum", capacity => {
    expect(scheduleTrialSchema.safeParse({ ...schedule, capacity }).success).toBe(true);
  });

  it.each([0, -1, 1.5, 11, 50])("rejects capacity %s", capacity => {
    expect(scheduleTrialSchema.safeParse({ ...schedule, capacity }).success).toBe(false);
  });
});
