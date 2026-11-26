import type { EnrollmentPaymentOutcome, OwnScheduledSession } from "@oak/shared";
import { scheduledTrainingTitle, scheduledClassLabel } from "../schedule/training-presentation";

/** Approved horizontal category order; categories do not grant access to unbuilt workflows. */
export const notificationCategories = ["Training", "Payment", "Schedule", "Attendance", "Assessment"] as const;
/** One category from notifications.png; no new endpoint or unread state is implied. */
export type NotificationCategory = typeof notificationCategories[number];
const day = (value: string | number) => new Date(value).toLocaleDateString("en-CA", { timeZone: "Asia/Manila" });

/**
 * Group already validated notifications by their recorded Manila date, newest first.
 * @param items Own, uniquely identified canonical timestamp records. @param now Current display clock.
 * @returns Nonempty Today/Older sections; Today is a date group, never an unread claim.
 * @remarks Pure: copies arrays, preserves source objects, does not persist or mark events read.
 */
export function groupNotifications<T extends { id: string; createdAt: string }>(items: readonly T[], now: number) {
  const today = day(now); const ordered = [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  return [{ title: "TODAY", items: ordered.filter(item => day(item.createdAt) === today) },
    { title: "OLDER", items: ordered.filter(item => day(item.createdAt) !== today) }].filter(group => group.items.length > 0);
}

/**
 * Derive enrollment confirmations from actual first-enrollment payment outcomes.
 * @param items Validated own terminal outcomes. @param category Current Training or Payment category.
 * @returns Confirmed outcomes for Training, all outcomes for Payment; never fabricated reminders.
 * @remarks Pure; no endpoint, registration-state mutation, read receipt or delivery claim.
 */
export function categoryOutcomes(items: readonly EnrollmentPaymentOutcome[], category: "Training" | "Payment") {
  return category === "Training" ? items.filter(item => item.status === "Confirmed") : [...items];
}

/**
 * Format a recorded class with the reference's program labels and 12-hour Manila time.
 * @param session Validated own session snapshot, including historical before snapshots.
 * @returns Display-only class label/date/time; no reminders or session ordinal are inferred.
 * @remarks Pure, with no mutation or I/O. Expects canonical validated timestamps.
 */
export function notificationSessionDetails(session: OwnScheduledSession) {
  const program = session.program === "kyorugi" ? "Kyorugi" : session.program === "poomsae" ? "Poomsae" : session.program === "mixed" ? "Mixed Program" : null;
  const time = (value: string) => new Date(value).toLocaleTimeString("en-PH", {
    timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit", hour12: true,
  }).toLowerCase();
  const date = (value: string) => new Date(value).toLocaleDateString("en-PH", {
    timeZone: "Asia/Manila", weekday: "short", month: "short", day: "numeric", year: "numeric",
  });
  return {
    label: `${scheduledTrainingTitle(session.trainingKind)} · ${scheduledClassLabel(session.trainingKind)}${program ? ` · ${program}` : ""}`,
    interval: `${date(session.startsAt)} · ${time(session.startsAt)} – ${day(session.startsAt) === day(session.endsAt) ? "" : `${date(session.endsAt)} · `}${time(session.endsAt)}`,
  };
}
