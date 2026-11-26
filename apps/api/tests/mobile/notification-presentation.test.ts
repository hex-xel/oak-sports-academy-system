import { describe, expect, it } from "vitest";
import type { EnrollmentPaymentOutcome, OwnScheduledSession } from "@oak/shared";
import { categoryOutcomes, groupNotifications, notificationSessionDetails } from "../../../mobile/features/notifications/notification-presentation.js";
const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const event = (index: number, createdAt: string, status: "Confirmed" | "Rejected" = "Confirmed"): EnrollmentPaymentOutcome => ({ id: id(index), paymentId: id(index + 10), createdAt, status });

describe("recorded Notifications presentation", () => {
  it("shows actual Manila overnight dates and readable programs without fabricating reminders", () => {
    const session: OwnScheduledSession = { id: id(1), assignmentId: id(2), version: 1, revisionId: id(3),
      trainingKind: "experienced-group", program: "mixed", coachName: "Synthetic Coach", areaName: "Synthetic Area",
      startsAt: "2026-11-13T15:30:00.000Z", endsAt: "2026-11-13T16:30:00.000Z", timezone: "Asia/Manila", status: "Published", cancellationReason: null };
    const details = notificationSessionDetails(session);
    expect(details.label).toBe("Regular Training · Group Class · Mixed Program");
    expect(details.interval).toContain("Nov 13");
    expect(details.interval).toContain("Nov 14");
    expect(details.interval).toContain("11:30 pm");
    expect(details.interval).toContain("12:30 am");
    expect(notificationSessionDetails({ ...session, trainingKind: "module-1-group", program: null }).label).toBe("Module 1 · Group Class");
    expect(notificationSessionDetails({ ...session, trainingKind: "module-2-group", program: null }).label).toBe("Module 2 · Group Class");
    expect(notificationSessionDetails({ ...session, trainingKind: "experienced-elite", program: "mixed" }).label)
      .toBe("Elite Training · One-on-One Private Coaching · Mixed Program");
    expect(details.interval).not.toMatch(/tomorrow|session \d|just now/i);
  });
  it("uses Manila midnight, not UTC midnight, and keeps newest-first stable identity order", () => {
    const now = Date.parse("2026-11-13T00:00:00.000Z");
    const before = event(1, "2026-11-12T15:59:59.999Z"); const midnight = event(2, "2026-11-12T16:00:00.000Z");
    const tie = event(3, midnight.createdAt); const rows = Object.freeze([before, midnight, tie]);
    const original = JSON.stringify(rows);
    expect(groupNotifications(rows, now)).toEqual([{ title: "TODAY", items: [tie, midnight] }, { title: "OLDER", items: [before] }]);
    expect(JSON.stringify(rows)).toBe(original);
    expect(groupNotifications(rows, Date.parse("2026-11-13T16:00:00.000Z"))).toEqual([{ title: "OLDER", items: [tie, midnight, before] }]);
  });
  it("derives Training confirmations only from confirmed outcomes and preserves rejected Payment history", () => {
    const rejected = event(1, "2026-11-12T15:00:00.000Z", "Rejected"); const confirmed = event(2, "2026-11-13T00:00:00.000Z");
    const rows = Object.freeze([rejected, confirmed]);
    expect(categoryOutcomes(rows, "Training")).toEqual([confirmed]);
    expect(categoryOutcomes(rows, "Payment")).toEqual([rejected, confirmed]);
    expect(categoryOutcomes([rejected], "Training")).toEqual([]);
    expect(groupNotifications([], Date.now())).toEqual([]);
  });
});
