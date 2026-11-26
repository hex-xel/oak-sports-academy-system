import Link from "next/link";
import "./module-progress.css";

const sections = [
  { href: "/training", label: "Module progress" },
  { href: "/training?section=fees", label: "Offer fees" },
  { href: "/training/belt-evaluations", label: "Belt evaluation applications" },
  { href: "/training/renewals-due", label: "Due renewals" },
] as const;

/**
 * Keep the Training header and section navigation visible on queue pages.
 * @param props Active route and nested page content or loading state.
 * @returns The shared Training queue layout.
 */
export function TrainingQueueLayout({ active, children }: {
  active: "/training/belt-evaluations" | "/training/renewals-due";
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <section className="module-workspace">
      <div className="top-bar">
        <div><small>Administrator / Training</small><h1>Training</h1></div>
      </div>
      <nav className="module-tabs" aria-label="Training sections">
        {sections.map(({ href, label }) => (
          <Link key={href} href={href} prefetch={false}
            className={href === active ? "admin-action-link" : "admin-action-link secondary"}
            aria-current={href === active ? "page" : undefined}>{label}</Link>
        ))}
      </nav>
      {children}
    </section>
  );
}
