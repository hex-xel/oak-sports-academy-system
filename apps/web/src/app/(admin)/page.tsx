import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { callApi } from "@/lib/api";
import { extractAdminToken } from "@/lib/session";

const queues = [
  { count: "newRegistrations", title: "New registrations", href: "/registrations?status=NEW", action: "Review registrations" },
  { count: "upcomingTrials", title: "Upcoming free trials", href: "/free-trial?queue=upcoming", action: "View scheduled trials" },
  { count: "waitingResults", title: "Free trials waiting for a result", href: "/free-trial?queue=waiting_result", action: "Review assessments" },
  { count: "approvedApplicants", title: "Approved Students", href: "/registrations?status=APPROVED", action: "View approved registrations" },
  { count: "pendingPayments", title: "Payments waiting for confirmation", href: "/payments", action: "Review pending payments" },
  { count: "pendingAbsences", title: "Absence reasons waiting for review", href: "/attendance/reasons", action: "Review pending absence reasons" },
  { count: "dueRenewals", title: "Students due for renewal", href: "/training/renewals-due", action: "View due renewals" },
  { count: "pendingBeltApplications", title: "Belt evaluation applications waiting for review", href: "/training/belt-evaluations", action: "Review applications" },
  { count: "todaySessions", title: "Today’s sessions", href: "/attendance", action: "Open today’s attendance" },
] as const;

type HomeTotals = Record<(typeof queues)[number]["count"], number>;

/** Render live queue totals and links for the authenticated Administrator. */
export default async function AdminHomePage(): Promise<React.JSX.Element> {
  const token = extractAdminToken((await cookies()).toString());
  if (!token) redirect("/login");
  const result = await callApi<HomeTotals>("/api/v1/admin/home/totals", {
    method: "GET", cache: "no-store", headers: { Authorization: `Bearer ${token}` },
  }).catch(() => null);
  if (result?.status === 401) redirect("/login?expired=true");
  const totals = result?.ok ? result.data : null;
  return (
    <>
      <div className="top-bar">
        <div>
          <small className="muted">Administrator / Home</small>
          <h1 style={{ margin: "4px 0 0" }}>Home</h1>
        </div>
        <span className="badge">Administrator</span>
      </div>

      {!totals && <div className="notice warning" role="status">Queue totals are unavailable. Open a queue to check its current records.</div>}

      <section aria-label="Academy operations" className="grid">
        {queues.map(({ count, title, href, action }) => (
          <Link key={href} className="card card-interactive" href={href} prefetch={false}
            style={{ textDecoration: "none", color: "inherit" }}>
            <h2 style={{ fontSize: "16px", fontWeight: 600, margin: "0 0 8px" }}>{title}</h2>
            {totals && Number.isSafeInteger(totals[count]) && totals[count] >= 0
              ? <div className="number">{totals[count]}</div>
              : <p className="muted">Count unavailable</p>}
            <p style={{ margin: 0, fontSize: "14px", color: "var(--forest)", fontWeight: 600 }}>
              {action} <span aria-hidden="true">→</span>
            </p>
          </Link>
        ))}
      </section>
    </>
  );
}
