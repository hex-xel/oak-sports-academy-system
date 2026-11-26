import type { StudentHomeActivity, StudentHomeSnapshot } from "@oak/shared";
import { ApiClientError } from "../../lib/api";
import { fetchStudentHome, parseStudentHomeSnapshot } from "../../lib/student-home-api";

/** Observable, in-memory state for one current-account Home view. */
export type StudentHomeViewState = Readonly<{
  status: "idle" | "loading" | "loaded" | "refreshing" | "stale" | "error";
  snapshot: StudentHomeSnapshot | null;
  error: string | null;
}>;

/** Injected bounded summary request; unknown results are always runtime-validated. */
export type StudentHomeLoader = (userId: string, activity: StudentHomeActivity) => Promise<unknown>;

function feedback(failure: unknown): string {
  if (failure instanceof ApiClientError) {
    if (failure.status === 403) return "Student Home is not available for this account. Contact the academy, or log out from Profile.";
    if (failure.status === 401) return "Your session has ended. Please sign in again.";
    if (failure.code === "TIMEOUT") return "Loading Home timed out. Please try again.";
    if (failure.code === "NETWORK_ERROR") return "Could not load Home. Check your connection and try again.";
    if (failure.status === 429) return "Too many requests. Wait before trying again.";
  }
  return "Could not load Home. Please try again.";
}

/**
 * Create a native-free Home lifecycle with current-account memory and request generations.
 * @param loader Bounded transport, defaulting to the existing authenticated API adapter.
 * @returns Snapshot/subscription, setAccount and explicit load operations.
 * @throws No request errors escape load; they become static safe view feedback.
 * @remarks setAccount(null) immediately clears private memory and invalidates pending
 * replies. Calls coalesce per generation; no timers, persistence, automatic replay or
 * session renewal are introduced. Network timeouts remain owned by the transport.
 */
export function createStudentHomeState(loader: StudentHomeLoader = fetchStudentHome) {
  let account: string | null = null;
  let generation = 0;
  let pending: Promise<void> | undefined;
  let state: StudentHomeViewState = { status: "idle", snapshot: null, error: null };
  const listeners = new Set<() => void>();
  const publish = (next: StudentHomeViewState) => {
    state = next;
    listeners.forEach(listener => listener());
  };
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setAccount: (userId: string | null) => {
      if (account === userId) return;
      account = userId;
      generation++;
      pending = undefined;
      publish({ status: "idle", snapshot: null, error: null });
    },
    load: (activity: StudentHomeActivity = "background"): Promise<void> => {
      if (!account) return Promise.resolve();
      if (pending) return pending;
      const userId = account;
      const current = generation;
      publish({ ...state, status: state.snapshot ? "refreshing" : "loading", error: null });
      pending = (async () => {
        // Assign the pending promise before invoking an injected loader that may
        // throw synchronously; its finally must not leave a completed request locked.
        await Promise.resolve();
        try {
          if (current !== generation || account !== userId) return;
          const snapshot = parseStudentHomeSnapshot(await loader(userId, activity), userId);
          if (current === generation && account === userId) publish({ status: "loaded", snapshot, error: null });
        } catch (failure) {
          if (current !== generation || account !== userId) return;
          const snapshot = failure instanceof ApiClientError && (failure.status === 401 || failure.status === 403)
            ? null : state.snapshot;
          publish({ status: snapshot ? "stale" : "error", snapshot, error: feedback(failure) });
        } finally {
          if (current === generation) pending = undefined;
        }
      })();
      return pending;
    },
  };
}
