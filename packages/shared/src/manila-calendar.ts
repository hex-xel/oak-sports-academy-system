const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit",
  day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/**
 * Format an instant as Manila date/time input values, independent of the device/server timezone.
 * @param instant Valid instant; defaults to the current clock when no argument is supplied.
 * @returns Sortable YYYY-MM-DD date and 24-hour HH:mm time, including 00:00 at midnight.
 * @throws RangeError for an invalid date. Pure formatting; no network, persistence or session effects.
 */
export function manilaCalendar(instant: Date = new Date()): { date: string; time: string } {
  const parts = Object.fromEntries(clock.formatToParts(instant).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/**
 * Check the scheduling rule: today or a later Manila calendar date, with today still selectable.
 * @param startsAt Proposed trial instant; invalid values are rejected.
 * @param now Trusted current clock (tests may supply a fixed instant).
 * @returns Whether the trial date is not before today; does not impose a new same-day time rule.
 * @remarks Pure. API callers use the server clock, never a request-supplied current date.
 */
export function isTrialDateAllowed(startsAt: Date, now: Date = new Date()): boolean {
  return Number.isFinite(startsAt.getTime()) && Number.isFinite(now.getTime()) &&
    manilaCalendar(startsAt).date >= manilaCalendar(now).date;
}
