"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";

interface NavItem {
  label: string;
  key: string;
  href?: string;
  disabled?: boolean;
}

/**
 * Mandated navigation items in exact specification order (§7 & proposal).
 * Items without active features in this slice are visibly presented as disabled with truthful copy.
 */
const NAV_ITEMS: readonly NavItem[] = [
  { href: "/", label: "Home", key: "home" },
  { href: "/registrations", label: "Registrations", key: "registrations" },
  { href: "/free-trial", label: "Free Trial", key: "trial" },
  { href: "/students", label: "Students", key: "students" },
  { href: "/training", label: "Training", key: "training" },
  { href: "/schedule", label: "Schedule", key: "schedule" },
  { href: "/attendance", label: "Attendance", key: "attendance" },
  { href: "/payments", label: "Payments", key: "payments" },
  { href: "/notifications", label: "Notifications", key: "notifications" },
];

/**
 * Client-side sidebar navigation component for the Administrator portal.
 *
 * Implements approved styling from docs/design/web/high-fidelity/registration-admin-proposal.html:
 * - Active item highlighted with gold-soft background and forest text.
 * - Disabled items dimmed with truthful descriptive subtitle.
 * - Preserves the exact 10-item menu order (§7).
 * - Handles authenticated Administrator logout via the BFF route handler.
 */
export function AdminNav(): React.JSX.Element {
  const pathname = usePathname();
  const [loggingOut, setLoggingOut] = useState(false);

  /**
   * Determine whether a navigation item is currently active based on pathname.
   */
  function isActive(href: string | undefined): boolean {
    if (!href) return false;
    if (href === "/") {
      return pathname === "/" || pathname === "/admin";
    }
    return pathname.startsWith(href);
  }

  /**
   * Handle user-initiated logout.
   * Calls the BFF POST /api/auth/admin/logout endpoint to revoke the session
   * in PostgreSQL and clear the HttpOnly cookie, then navigates to /login.
   */
  async function handleLogout(): Promise<void> {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await fetch("/api/auth/admin/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
    } finally {
      window.location.assign("/login");
    }
  }

  return (
    <nav aria-label="Main menu">
      {NAV_ITEMS.map((item) => {
        if (item.disabled || !item.href) {
          return (
            <span key={item.key} className="nav-disabled" aria-disabled="true">
              {item.label}
              <small>Not available in this slice</small>
            </span>
          );
        }

        const active = isActive(item.href);
        return (
          <Link
            key={item.key}
            href={item.href}
            aria-current={active ? "page" : undefined}
          >
            {item.label}
          </Link>
        );
      })}

      <button
        type="button"
        className="nav-logout"
        onClick={handleLogout}
        disabled={loggingOut}
      >
        {loggingOut ? "Logging out…" : "Log out"}
      </button>
    </nav>
  );
}
