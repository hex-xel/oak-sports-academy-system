import Link from "next/link";
import type { ComponentProps } from "react";

/** Links to an Admin parent page with the sticker sheet's arrow-left icon and outline style. */
export function AdminBackLink({ children, ...props }: Omit<ComponentProps<typeof Link>, "className">) {
  return <Link {...props} className="admin-action-link secondary admin-back-link">
    <span className="admin-back-link-content">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M19 12H5m7 7-7-7 7-7" />
      </svg>
      {children}
    </span>
  </Link>;
}
