import { ApiClientError } from "../../lib/api";
import { fetchEvaluations, type EvaluationPage } from "../../lib/module-3-schedule-api";
import { scheduleMonth } from "../../lib/schedule-api";

const initial = () => ({ page: null as EvaluationPage | null, busy: false, error: null as string | null, retryAt: 0 });
/** Account/range-scoped evaluation state; late replies cannot repopulate a signed-out or different calendar.
 * @param load Validated own-page adapter, injectable for native-free tests.
 * @returns Explicit refresh/more and scope actions, with safe errors and Retry-After. No polling or persistence.
 */
export function createEvaluationState(load: typeof fetchEvaluations = fetchEvaluations) {
  let state = initial(); let account: string | null = null; let month = ""; let generation = 0; let pending: Promise<void> | null = null;
  const listeners = new Set<() => void>(); const publish = (patch: Partial<typeof state>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  function read(interactive = false, more = false): Promise<void> {
    if (!account || !month || Date.now() < state.retryAt) return Promise.resolve(); if (pending) return pending;
    const user = account; const range = month; const stamp = generation; const previous = state.page; const cursor = more ? previous?.nextCursor ?? null : null;
    if (more && !cursor) return Promise.resolve(); publish({ busy: true, error: null });
    pending = Promise.resolve().then(async () => {
      try {
        const page = await load(user, range, cursor, interactive); if (stamp !== generation || user !== account) return;
        if (page.studentId !== user || (more && (page.nextCursor === cursor || page.items.some(item => item.id <= cursor!)))) throw new ApiClientError("INVALID_RESPONSE");
        const items = more && previous ? [...previous.items, ...page.items] : page.items;
        publish({ page: { ...page, items }, busy: false, retryAt: 0 });
      } catch (failure) {
        if (stamp !== generation || user !== account) return;
        const denied = failure instanceof ApiClientError && [401, 403].includes(failure.status);
        const limited = failure instanceof ApiClientError && failure.status === 429;
        publish({ page: denied ? null : previous, busy: false,
          retryAt: limited ? Date.now() + (failure.retryAfter && /^\d{1,6}$/.test(failure.retryAfter) ? Math.max(1, Number(failure.retryAfter)) : 60) * 1000 : 0,
          error: denied ? "Your access changed. Sign in again to view your evaluations." : limited ? "Too many requests. Wait before retrying."
            : failure instanceof ApiClientError && failure.code === "TIMEOUT" ? "Loading evaluations timed out. Please retry." : "Could not load evaluations. Check your connection and retry." });
      } finally { if (stamp === generation && user === account) pending = null; }
    }); return pending;
  }
  return { getSnapshot: () => state, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    scope: (user: string | null, value: string) => { if (user) scheduleMonth(value); if (user === account && value === month) return;
      account = user; month = value; generation++; pending = null; state = initial(); listeners.forEach(listener => listener()); },
    refresh: (interactive = true) => read(interactive), more: () => read(true, true) };
}
