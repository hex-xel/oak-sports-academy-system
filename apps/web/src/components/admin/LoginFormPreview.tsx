"use client";

import { FormEvent, useId, useState } from "react";
import Link from "next/link";

/**
 * Static login UI preview.
 *
 * Collects no real credentials and makes no API calls. The submit action only
 * demonstrates UI navigation to the static admin preview route.
 */
export function LoginFormPreview(): React.JSX.Element {
  const emailId = useId();
  const passwordId = useId();
  const [busy, setBusy] = useState(false);

  function onSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setBusy(true);
    // UI-only preview: no authentication request. Keep feedback visible briefly.
    window.setTimeout(() => {
      setBusy(false);
      window.location.assign("/preview");
    }, 250);
  }

  return (
    <div className="card">
      <h2>Log in</h2>
      <p className="muted">Use your Administrator account.</p>
      <form onSubmit={onSubmit}>
        <label htmlFor={emailId}>Email</label>
        <input
          id={emailId}
          type="email"
          autoComplete="username"
          placeholder="Enter your email address"
          required
        />
        <label htmlFor={passwordId}>Password</label>
        <input
          id={passwordId}
          type="password"
          autoComplete="current-password"
          placeholder="Enter your password"
          required
        />
        <p>
          <small>UI preview: do not enter real credentials. No login request is sent.</small>
        </p>
        <button type="submit" disabled={busy}>
          {busy ? "Logging in…" : "Preview Home"}
        </button>
      </form>
      <p className="muted">Password recovery is outside this demonstration.</p>
      <details>
        <summary>Login states</summary>
        <p>
          Submitting: “Logging in…” with duplicate submission blocked. Invalid credentials:
          “Email or password is incorrect.” Timeout/offline: retain email, offer Log in
          again. Expired session: return here with “Your session has ended. Please log in
          again.” Forbidden: explain Administrator access is required.
        </p>
      </details>
      <p className="muted">
        Real routes live under <Link href="/admin">/admin</Link> and remain protected by
        middleware; this preview avoids session/API connections.
      </p>
    </div>
  );
}
