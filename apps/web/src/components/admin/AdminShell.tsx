import Link from "next/link";
import { ADMIN_MENU } from "./synthetic-data";

interface AdminShellProps {
  /** Current section key used for aria-current and heading context. */
  current: "home" | "registrations" | "detail" | "trial";
  /** Route prefix, e.g. "/preview" for static review or "/admin" for real routes. */
  basePath: string;
  /** Page heading shown in the workspace top bar. */
  heading: string;
  /** Small location label, e.g. "Home" or "Registrations". */
  location: string;
  children: React.ReactNode;
}

/**
 * Shared Admin shell matching the approved T002 registration-admin proposal.
 *
 * This component renders the mandated menu order and marks unbuilt modules as
 * unavailable. It does not fetch data, check sessions, or perform mutations.
 */
export function AdminShell({
  current,
  basePath,
  heading,
  location,
  children,
}: AdminShellProps): React.JSX.Element {
  const currentMenuKey = current === "detail" ? "registrations" : current;

  return (
    <>
      <div className="review-banner">
        <strong>Admin UI preview — not connected</strong> · Synthetic data only. No API,
        session, file, or email operations are performed.
      </div>
      <div className="shell">
        <aside className="sidebar">
          {/* eslint-disable-next-line @next/next/no-img-element -- static public asset, no optimization config required */}
          <img src="/images/oak-sports-academy-logo.png" alt="Oak Sports Academy crest" />
          <span className="brand-title">
            Oak Sports Academy
            <br />
            <small>Administrator</small>
          </span>
          <nav aria-label="Main menu">
            {ADMIN_MENU.map((item) =>
              item.available ? (
                <Link
                  key={item.key}
                  href={`${basePath}${item.href || ""}`}
                  aria-current={item.key === currentMenuKey ? "page" : undefined}
                >
                  {item.label}
                </Link>
              ) : (
                <span key={item.key} className="nav-disabled" aria-disabled="true">
                  {item.label}
                  <small>Not available in this slice</small>
                </span>
              ),
            )}
            <Link href="/login">Log out</Link>
          </nav>
        </aside>
        <main className="workspace">
          <div className="top-bar">
            <div>
              <small>Administrator / {location}</small>
              <h1>{heading}</h1>
            </div>
            <span className="badge">UI preview</span>
          </div>
          {children}
        </main>
      </div>
    </>
  );
}
