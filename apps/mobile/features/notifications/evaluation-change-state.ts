import type { EvaluationChangePage } from "../../lib/evaluation-changes-api";
import { ApiClientError } from "../../lib/api";
import { fetchEvaluationChanges, parseEvaluationChanges } from "../../lib/evaluation-changes-api";

/** Account-local schedule feed state, independent of payment notifications and delivery status. */
export type EvaluationChangeViewState = Readonly<{ page: EvaluationChangePage | null; busy: boolean; error: string | null; retryAt: number }>;
/** Runtime-validated result is still rechecked at the current-account UI boundary for injected loaders. */
export type EvaluationChangeLoader = (userId: string, cursor: string | null, interactive: boolean) => Promise<unknown>;

/**
 * Create bounded, native-free notification memory with account-generation isolation.
 * @param loader Single-attempt loader; default uses existing token/401/timeout transport.
 * @returns Snapshot/subscription, account reset and explicit load/refresh/more actions.
 * @remarks Clears on sign-out/unmount, coalesces duplicate actions and discards stale replies.
 * Request errors become safe feedback. No persistence, polling, read receipts or auto-retry.
 */
export function createEvaluationChangeState(loader: EvaluationChangeLoader = fetchEvaluationChanges) {
  let account: string | null = null; let generation = 0;
  let state: EvaluationChangeViewState = { page: null, busy: false, error: null, retryAt: 0 };
  let pending: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const publish = (value: EvaluationChangeViewState) => { state = value; listeners.forEach(listener => listener()); };
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setAccount: (id: string | null) => {
      account = id; ++generation; pending = null; publish({ page: null, busy: false, error: null, retryAt: 0 });
    },
    load(interactive = false, more = false): Promise<void> {
      if (Date.now() < state.retryAt) return Promise.resolve();
      if (pending) return pending;
      if (!account || (more && !state.page?.nextCursor)) return Promise.resolve();
      const user = account; const current = generation; const previous = state.page;
      const cursor = more ? previous?.nextCursor ?? null : null;
      publish({ ...state, busy: true, error: null, retryAt: 0 });
      // Defer injected loader invocation until pending has been assigned. A synchronous
      // transport/configuration throw must not leave a settled promise blocking Retry.
      pending = Promise.resolve().then(async () => {
        try {
          if (current !== generation || account !== user) return;
          const raw = await loader(user, cursor, interactive);
          if (current !== generation || account !== user) return;
          const page = parseEvaluationChanges(raw, user);
          if (more && cursor === page.nextCursor) throw new ApiClientError("INVALID_RESPONSE");
          if (more && previous) {
            const seen = new Set(previous.items.map(item => item.id));
            const last=previous.items.at(-1); const first=page.items[0];
            if (page.items.some(item=>seen.has(item.id)) || (last && first && (first.createdAt>last.createdAt || (first.createdAt===last.createdAt && first.id>=last.id)))) throw new ApiClientError("INVALID_RESPONSE");
            publish({ page: { ...page, items: [...previous.items, ...page.items.filter(item => !seen.has(item.id))] }, busy: false, error: null, retryAt: 0 });
          } else publish({ page, busy: false, error: null, retryAt: 0 });
        } catch (failure) {
          if (current !== generation || account !== user) return;
          const denied = failure instanceof ApiClientError && [401, 403].includes(failure.status);
          const error = failure instanceof ApiClientError && failure.status === 401 ? "Your session has ended. Please sign in again."
            : denied ? "Evaluation notifications are unavailable for this account."
            : failure instanceof ApiClientError && failure.status === 429 ? "Too many requests. Wait before trying again."
            : failure instanceof ApiClientError && failure.code === "TIMEOUT" ? "Loading notifications timed out. Try again."
            : failure instanceof ApiClientError && failure.status === 404 ? "Notifications are temporarily unavailable. Try again later or contact the academy."
            : failure instanceof ApiClientError && failure.status >= 500 ? "The academy server could not load notifications. Please retry."
            : failure instanceof ApiClientError && failure.code === "NETWORK_ERROR" ? "Could not connect. Check your connection, then retry."
            : failure instanceof ApiClientError && failure.code === "INVALID_RESPONSE" ? "Evaluation updates could not be read. Reload the app or contact the academy."
            : "Could not load evaluation updates. Please retry.";
          publish({ page: denied ? null : previous, busy: false, error, retryAt: failure instanceof ApiClientError && failure.status === 429
            ? Date.now() + (failure.retryAfter && /^\d{1,6}$/.test(failure.retryAfter) ? Math.max(1, Number(failure.retryAfter)) : 60) * 1000 : 0 });
        } finally { if (current === generation) pending = null; }
      });
      return pending;
    },
  };
}

