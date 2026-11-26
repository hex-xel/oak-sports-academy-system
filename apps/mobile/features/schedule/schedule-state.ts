import type { StudentSchedulePage } from "@oak/shared";
import { scheduleSelection } from "../../lib/schedule-selection";
import { ApiClientError } from "../../lib/api";
import { fetchSchedule, scheduleDate, scheduleMonth } from "../../lib/schedule-api";
const initial = () => ({ month: scheduleDate().slice(0, 7), selected: null as string | null, page: null as StudentSchedulePage | null,
  busy: false, activity: null as "loading" | "refreshing" | "paging" | null, error: null as string | null, retryAt: 0 });
/**
 * Own-account/range-keyed read state. New month/account invalidates older replies and private selections.
 * @param load Trusted validated bounded adapter. @returns Explicit month/select/refresh/page actions and subscriptions.
 * @remarks No booking, mutation replay, polling or persistent cache; denied reads clear private records.
 */
export function createScheduleState(load: typeof fetchSchedule = fetchSchedule) {
  let state = initial(); let account: string | null = null; let generation = 0; let pending: Promise<void> | null = null;
  const listeners = new Set<() => void>(); const publish = (patch: Partial<typeof state>) => { state = { ...state, ...patch }; listeners.forEach(fn => fn()); };
  function read(interactive = false, more = false): Promise<void> {
    if (!account || Date.now() < state.retryAt) return Promise.resolve(); if (pending) return pending;
    const user = account; const stamp = generation; const month = state.month; const previous = state.page;
    const cursor = more ? previous?.nextCursor ?? null : null; if (more && !cursor) return Promise.resolve();
    publish({ busy: true, activity: more ? "paging" : previous ? "refreshing" : "loading", error: null });
    pending = Promise.resolve().then(async () => {
      try {
        const page = await load(user, month, cursor, interactive); if (stamp !== generation || account !== user) return;
        if (more && cursor === page.nextCursor) throw new ApiClientError("INVALID_RESPONSE");
        const items = more && previous ? [...new Map([...previous.items, ...page.items].map(item => [item.assignmentId, item])).values()]
          .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.id.localeCompare(b.id)) : page.items;
        publish({ page: { ...page, items, availability: items.length ? "scheduled" : page.availability }, busy: false, activity: null, retryAt: 0 });
      } catch (failure) {
        if (stamp !== generation || account !== user) return;
        const denied = failure instanceof ApiClientError && [401, 403].includes(failure.status);
        const limited = failure instanceof ApiClientError && failure.status === 429;
        publish({ busy: false, activity: null, page: denied ? null : previous, selected: denied ? null : state.selected,
          retryAt: limited ? Date.now() + (failure.retryAfter && /^\d{1,6}$/.test(failure.retryAfter) ? Math.max(1, Number(failure.retryAfter)) : 60) * 1000 : 0,
          error: denied ? "Your session or access changed. Sign in again to view your schedule."
            : limited ? "Too many requests. Wait before retrying."
            : failure instanceof ApiClientError && failure.code === "INVALID_RESPONSE" ? "Schedule data could not be read. Refresh or contact the academy."
            : failure instanceof ApiClientError && failure.code === "TIMEOUT" ? "Loading your schedule timed out. Please retry."
            : failure instanceof ApiClientError && failure.status >= 500 ? "The academy server could not load your schedule. Please retry."
            : "Could not load your schedule. Check your connection and retry." });
      } finally { if (stamp === generation && account === user) pending = null; }
    }); return pending;
  }
  return { getSnapshot: () => state, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setAccount: (id: string | null) => { if (id === account) return; account = id; generation++; pending = null; state = initial(); listeners.forEach(fn => fn()); },
    month: (month: string) => { scheduleMonth(month); if (month === state.month) return; generation++; pending = null; publish({ month, page: null, selected: null, busy: false, activity: null, error: null }); void read(true); },
    openDate: (value: unknown) => { const date = scheduleSelection(value); if (!date) return;
      if (state.month !== date.slice(0, 7)) { generation++; pending = null; publish({ month: date.slice(0, 7), page: null, busy: false, activity: null, error: null }); }
      publish({ selected: date }); void read(false); },
    select: (date: string) => { if (scheduleMonth(state.month).days.includes(date)) publish({ selected: date }); },
    refresh: (interactive = true) => read(interactive), more: () => read(true, true) };
}
