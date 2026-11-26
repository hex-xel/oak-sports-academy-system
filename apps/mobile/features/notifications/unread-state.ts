/** Implemented feed markers; Evaluation shares the visible Schedule tab but is acknowledged independently. */
export type UnreadCategory = "Training" | "Payment" | "Schedule" | "Assessment" | "Evaluation" | "Belt" | "Checklist" | "Attendance";
/** Visible category tabs; several independent recorded feeds share Training or Schedule. */
export type NotificationTab="Training"|"Payment"|"Schedule"|"Attendance"|"Assessment";
/** Minimal device-local seen timestamps; no notification content is persisted. */
export type SeenNotifications = Partial<Record<UnreadCategory, number>>;
const categories: readonly UnreadCategory[] = ["Training", "Payment", "Schedule", "Assessment", "Evaluation", "Belt", "Checklist", "Attendance"];

/** Restore bounded timestamp markers, rejecting malformed or unrelated stored values. */
export function parseSeenNotifications(raw: string | null): SeenNotifications {
  if (!raw || raw.length > 512) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const result: SeenNotifications = {};
    for (const category of categories) {
      const stamp = (value as Record<string, unknown>)[category];
      if (typeof stamp === "number" && Number.isSafeInteger(stamp) && stamp >= 0) result[category] = stamp;
    }
    return result;
  } catch { return {}; }
}

/** Return the newest recorded event time, never substituting the device's current time. */
export function newestNotification(items: readonly { createdAt: string }[]): number {
  return items.reduce((newest, item) => {
    const stamp = Date.parse(item.createdAt);
    return Number.isFinite(stamp) ? Math.max(newest, stamp) : newest;
  }, 0);
}

/** Indicate unseen recorded events independently for each category. */
export function hasUnreadNotifications(latest: SeenNotifications, seen: SeenNotifications): boolean {
  return categories.some(category => (latest[category] ?? 0) > (seen[category] ?? 0));
}

/**
 * Map private feed markers onto their visible notification tabs without acknowledging any feed.
 * @param latest Successfully retrieved recorded timestamps; failed feeds retain their previous known value.
 * @param seen Account-local timestamps actually displayed on the focused notification category.
 * @returns One dot flag per visible tab, consistent with the global icon's independent feed markers.
 * @remarks Pure; empty/missing feeds do not invent an unread event or change stored markers.
 */
export function notificationTabUnread(latest:SeenNotifications,seen:SeenNotifications):Readonly<Record<NotificationTab,boolean>>{
  const unread=(feeds:readonly UnreadCategory[])=>feeds.some(feed=>(latest[feed]??0)>(seen[feed]??0));
  return {Training:unread(["Training","Belt","Checklist"]),Payment:unread(["Payment"]),
    Schedule:unread(["Schedule","Evaluation"]),Attendance:unread(["Attendance"]),Assessment:unread(["Assessment"])};
}
