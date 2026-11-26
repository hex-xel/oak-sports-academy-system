import { api, ApiClientError } from "../../lib/api";

/** In-memory own-photo state; a missing upload is distinct from a recoverable loading failure. */
export type ProfilePhotoState = Readonly<{ status: "idle" | "loading" | "ready" | "missing" | "error";
  uri: string | null; error: string | null; retryAt: number }>;
/** Account-generation-bound loader; default performs an authenticated binary read with no persistence. */
export type ProfilePhotoLoader = () => Promise<string | null>;

async function loadPhoto(): Promise<string | null> {
  const image = await api.profilePhoto();
  if (!image) return null;
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    const timer = setTimeout(() => { reader.abort(); reject(new ApiClientError("TIMEOUT")); }, 10_000);
    reader.onload = () => { clearTimeout(timer); typeof reader.result === "string" ? resolve(reader.result) : reject(new ApiClientError("INVALID_RESPONSE")); };
    reader.onerror = reader.onabort = () => { clearTimeout(timer); reject(new ApiClientError("INVALID_RESPONSE")); };
    reader.readAsDataURL(image);
  });
}

/**
 * Keep private avatar bytes in account-local memory and discard late requests after navigation/logout.
 * @param loader Native-free injection for lifecycle checks; defaults to the authorized own-photo API.
 * @returns Snapshot/subscription, account clearing, image-error and explicit retry actions.
 * @remarks No disk, public URL, token URL, guessed photo or automatic retry; concurrent loads coalesce.
 */
export function createProfilePhotoState(loader: ProfilePhotoLoader = loadPhoto) {
  let account: string | null = null, generation = 0;
  let state: ProfilePhotoState = { status: "idle", uri: null, error: null, retryAt: 0 };
  let pending: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const publish = (value: ProfilePhotoState) => { state = value; listeners.forEach(listener => listener()); };
  const failed = (error: string, retryAt = 0) => publish({ status: "error", uri: null, error, retryAt });
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setAccount: (id: string | null) => { account = id; generation++; pending = null; publish({ status: "idle", uri: null, error: null, retryAt: 0 }); },
    imageFailed: () => failed("Your photo could not be displayed. Retry loading it."),
    load(): Promise<void> {
      if (!account || Date.now() < state.retryAt) return Promise.resolve();
      if (pending) return pending;
      const current = generation, user = account;
      publish({ status: "loading", uri: null, error: null, retryAt: 0 });
      pending = Promise.resolve().then(async () => {
        try {
          if (current !== generation || user !== account) return;
          const uri = await loader();
          if (current !== generation || user !== account) return;
          if (uri !== null && (typeof uri !== "string" || !/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(uri) || uri.length > 7_000_000)) throw new ApiClientError("INVALID_RESPONSE");
          publish({ status: uri ? "ready" : "missing", uri, error: null, retryAt: 0 });
        } catch (failure) {
          if (current !== generation || user !== account) return;
          const wait = failure instanceof ApiClientError && failure.status === 429
            ? Date.now() + (failure.retryAfter && /^\d{1,6}$/.test(failure.retryAfter) ? Math.max(1, Number(failure.retryAfter)) : 60) * 1000 : 0;
          failed(failure instanceof ApiClientError && failure.status === 401 ? "Your session has ended. Please sign in again."
            : "Your photo could not be loaded. Check your connection and retry.", wait);
        } finally { if (current === generation) pending = null; }
      });
      return pending;
    },
  };
}
