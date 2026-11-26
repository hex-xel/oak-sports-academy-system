import { ApiClientError } from "../../lib/api";
import { TokenStorageError } from "../../lib/token-store";
import type { UserSummary } from "@oak/shared";

/** Safe shared recovery copy; the client cannot distinguish server expiry/revocation causes. */
export const SESSION_ENDED_MESSAGE = "Your session has ended. Please log in again to continue.";

/**
 * Allow only exact implemented Student destinations for sign-in recovery.
 * @param value Untrusted route input, including potentially repeated query values.
 * @returns Exact implemented Student destination or undefined; no queries/fragments/redirect URLs accepted.
 * @remarks Pure, no navigation or authorization effects. Each destination retains its session gate.
 */
export function intendedRoute(value: unknown): "/" | "/training" | "/notifications" | "/schedule" | "/profile" | "/profile/attendance" | "/profile/manage" | undefined {
  return value === "/" || value === "/training" || value === "/notifications" || value === "/schedule" ||
    value === "/profile" || value === "/profile/attendance" || value === "/profile/manage" ? value : undefined;
}

/**
 * Recheck the current server-confirmed Student before choosing a recovery destination.
 * @param value Untrusted desired route. @param user Verified current identity or null.
 * @returns Allowlisted destination (Home fallback), or undefined for an ineligible identity.
 * @remarks Pure; no role/access is granted and no navigation/session side effect occurs.
 */
export function recoveryDestination(value: unknown, user: UserSummary | null): ReturnType<typeof intendedRoute> {
  if (user?.role !== "STUDENT" || user.status !== "ACTIVE") return undefined;
  return intendedRoute(value) ?? "/";
}

/** Returns reviewed login feedback for unknown failures; never renders server/native diagnostic text. */
export function loginMessage(error: unknown): string {
  if (error instanceof TokenStorageError) return "Your session could not be saved securely. Please try again.";
  if (!(error instanceof ApiClientError)) return "Unable to log in. Please try again.";
  switch (error.code) {
    case "INVALID_CREDENTIALS": return "Email or password is incorrect.";
    case "EMAIL_NOT_VERIFIED": return "Please verify your email before logging in.";
    case "ACCOUNT_PENDING_APPROVAL": return "Your account is awaiting academy approval.";
    case "ACCOUNT_SUSPENDED": return "Your account is suspended. Please contact the academy.";
    case "FORBIDDEN": return "This account cannot access the Student app.";
    case "NETWORK_ERROR": return "Unable to connect. Check your connection and try again.";
    case "TIMEOUT": return "The server is taking longer than expected. Tap Log in to try again.";
    case "RATE_LIMITED": return "Too many attempts. Please wait before trying again.";
    default: return "Unable to log in. Please try again.";
  }
}

/** Converts HTTP delta-seconds/date to a deadline; malformed values use the login window, no automatic retry. */
export function retryDeadline(value: string | null, now = Date.now()): number {
  const seconds = value !== null && /^\d+$/.test(value) ? Number(value) : NaN;
  const date = value !== null ? Date.parse(value) : NaN;
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Number.isFinite(date) ? Math.max(0, date - now) : 900_000;
  return now + Math.min(delay, 2_147_000_000);
}
