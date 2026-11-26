"use client";

import { FormEvent, useId, useState, useEffect, useRef } from "react";

/**
 * Client-side Administrator login form.
 *
 * Implements approved UI states from docs/design/web/high-fidelity/registration-admin-proposal.html:
 * - Default: Clear persistent labels, accessible inputs, visible focus rings.
 * - Submitting: "Logging in…" indicator with disabled submit button preventing duplicate submissions.
 * - Invalid credentials: Accessible error alert banner preserving entered email for correction.
 * - Forbidden: Clear feedback that Administrator credentials are required.
 * - Network / Timeout: Contextual offline error notice.
 * - Expired session: Contextual warning when redirected due to session idle timeout.
 * - Success: Full-page redirect on same-origin session cookie creation.
 */
export function LoginForm(): React.JSX.Element {
  const emailId = useId();
  const passwordId = useId();

  const [isExpired, setIsExpired] = useState(false);
  const [safeNext, setSafeNext] = useState("/");

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const passwordInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Safely parse URL search parameters on the client
    const params = new URLSearchParams(window.location.search);
    setIsExpired(params.get("expired") === "true");
    const rawNext = params.get("next");
    if (rawNext && rawNext.startsWith("/") && !rawNext.startsWith("//")) {
      setSafeNext(rawNext);
    }
  }, []);

  /**
   * Handle form submission to the BFF login endpoint (/api/auth/admin/login).
   */
  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;

    setBusy(true);
    setErrorMessage(null);

    try {
      const response = await fetch("/api/auth/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim(), password }),
      });

      if (response.ok) {
        // Successful login: Set-Cookie established on same origin. Full reload initializes layout.
        window.location.assign(safeNext);
        return;
      }

      // Map HTTP error status codes to helpful, truthful user-facing messages
      const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string };

      if (response.status === 401 || data.code === "INVALID_CREDENTIALS") {
        setErrorMessage("Email or password is incorrect.");
      } else if (response.status === 403 || data.code === "FORBIDDEN") {
        setErrorMessage("Administrator access is required. Student accounts cannot sign in here.");
      } else if (response.status === 429 || data.code === "RATE_LIMITED") {
        setErrorMessage("Too many sign-in attempts. Please wait a few moments and try again.");
      } else {
        setErrorMessage(data.message || "An unexpected error occurred. Please try again.");
      }

      // Clear password for security and return focus to password field
      setPassword("");
      passwordInputRef.current?.focus();
    } catch {
      // Network disconnect, abort, or offline
      setErrorMessage("Could not reach the authentication server. Please check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div style={{ marginBottom: "20px" }}>
        <h2 style={{ fontSize: "18px", fontWeight: 700, margin: "0 0 4px", color: "var(--ink)" }}>
          Log in
        </h2>
        <p className="muted" style={{ margin: 0, fontSize: "14px" }}>
          Enter your administrator credentials to access the management portal.
        </p>
      </div>

      {isExpired && !errorMessage && (
        <div
          role="status"
          className="notice warning"
        >
          Your session has ended. Please sign in again to continue.
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          aria-live="assertive"
          className="notice error"
          style={{
            margin: "0 0 16px",
            fontSize: "14px",
          }}
        >
          {errorMessage}
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate={false} aria-busy={busy}>
        <div>
          <label htmlFor={emailId}>Email address</label>
          <input
            id={emailId}
            type="email"
            autoComplete="username"
            placeholder="admin@example.test"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={busy}
            required
          />
        </div>

        <div>
          <label htmlFor={passwordId}>Password</label>
          <input
            ref={passwordInputRef}
            id={passwordId}
            type="password"
            autoComplete="current-password"
            placeholder="••••••••"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={busy}
            required
          />
        </div>

        <div style={{ marginTop: "24px" }}>
          <button
            type="submit"
            disabled={busy || !email.trim() || !password}
            style={{
              width: "100%",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "8px",
            }}
          >
            {busy ? (
              <>
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  style={{ animation: "spin 1s linear infinite" }}
                >
                  <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                  <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
                </svg>
                <span>Logging in…</span>
              </>
            ) : (
              "Log in"
            )}
          </button>
        </div>
      </form>
    </div>
  );
}
