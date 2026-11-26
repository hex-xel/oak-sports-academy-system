import { AdminRetryView } from "@/components/admin/AdminRetryView";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import type { AdminAbsencePage } from "@shared/attendance";
import type { AdminDeliveryPage } from "@shared/admin-deliveries";
import { apiListPayments, callApi } from "@/lib/api";
import { extractAdminToken } from "@/lib/session";

const date = new Intl.DateTimeFormat("en-PH", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Manila",
});
const deliveryKind = { TRIAL: "Trial schedule", RESULT: "Assessment result", PAYMENT: "Payment outcome",
  ENROLLMENT_REMINDER: "Enrollment reminder" } as const;
const deliveryState = { PENDING: "Pending", SENT: "Provider accepted", FAILED: "Failed" } as const;

/**
 * Displays bounded pending queue previews through the existing protected APIs.
 * @param props Optional cursor for older email deliveries.
 * @returns Admin queue previews and links to the existing review workflows.
 */
export default async function AdminNotificationsPage({ searchParams }: {
  searchParams: Promise<{ cursor?: string | string[]; kind?: string; state?: string }>;
}): Promise<React.JSX.Element> {
  const token = extractAdminToken((await cookies()).toString());
  if (!token) redirect("/login");
  const { cursor, kind, state } = await searchParams;
  const filters = Object.fromEntries([
    ["kind", typeof kind === "string" && Object.hasOwn(deliveryKind, kind) ? kind : ""],
    ["state", typeof state === "string" && Object.hasOwn(deliveryState, state) ? state : ""],
  ].filter(([, value]) => value));
  const query = new URLSearchParams(filters);
  if (typeof cursor === "string" && /^[\w-]{1,256}$/.test(cursor)) query.set("cursor", cursor);
  const [payments, absences, deliveries] = await Promise.all([
    apiListPayments(token, new URLSearchParams({ status: "Pending", limit: "5" })).catch(() => null),
    callApi<AdminAbsencePage>("/api/v1/admin/attendance/reasons?state=Pending&limit=5", {
      method: "GET", cache: "no-store", headers: { Authorization: `Bearer ${token}` },
    }).catch(() => null),
    callApi<AdminDeliveryPage>(`/api/v1/admin/notifications/deliveries?${query}`, {
      method: "GET", cache: "no-store", headers: { Authorization: `Bearer ${token}` },
    }).then(result => {
      if (!result.ok) console.warn("[admin delivery history] API status:", result.status);
      return result;
    }).catch((error: unknown) => {
      const timedOut = error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
      console.warn("[admin delivery history]", timedOut ? "API request timed out" : "API request failed");
      return null;
    }),
  ]);
  if (payments?.status === 401 || absences?.status === 401 || deliveries?.status === 401) redirect("/login?expired=true");
  return (
    <>
      <h1>Notifications</h1>
      <section className="grid" aria-label="Review queues">
        <article className="card">
          <h2><Link href="/payments">Pending payments</Link></h2>
          {!payments?.ok ? <p>{payments?.status === 403 ? "Access to payments is restricted." : "Payments could not be loaded. Reload to retry."}</p>
            : payments.data.items.length === 0 ? <p>No pending payments.</p>
            : <ul>{payments.data.items.map(({ payment, student, kind }) => (
              <li key={payment.id}>
                <Link href={`/payments/${payment.id}`}>{student.name}</Link>
                {" · "}{kind === "RENEWAL" ? "Renewal" : "First enrollment"}
                {" · "}<time dateTime={payment.createdAt}>{date.format(new Date(payment.createdAt))}</time>
              </li>
            ))}</ul>}
        </article>
        <article className="card">
          <h2><Link href="/attendance/reasons">Pending absence reasons</Link></h2>
          {!absences?.ok ? <p>{absences?.status === 403 ? "Access to absence reasons is restricted." : "Absence reasons could not be loaded. Reload to retry."}</p>
            : absences.data.items.length === 0 ? <p>No pending absence reasons.</p>
            : <ul>{absences.data.items.map(item => (
              <li key={item.id}>{item.studentName}
                {" · "}<time dateTime={item.submittedAt}>{date.format(new Date(item.submittedAt))}</time>
              </li>
            ))}</ul>}
        </article>
      </section>
      <section className="card notifications-delivery-history" aria-labelledby="delivery-history">
        <h2 id="delivery-history">Delivery history</h2>
        <form action="/notifications#delivery-history">
          <div className="fields">
            <label>Notification type<select name="kind" defaultValue={filters.kind ?? ""}>
              <option value="">All types</option>
              {Object.entries(deliveryKind).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select></label>
            <label>Delivery status<select name="state" defaultValue={filters.state ?? ""}>
              <option value="">All statuses</option>
              {Object.entries(deliveryState).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select></label>
          </div>
          <div className="actions"><button type="submit">Apply filters</button>
            <Link className="delivery-filter-reset" href="/notifications#delivery-history">Clear filters</Link></div>
        </form>
        {!deliveries?.ok ? <div className="notice error" role="alert"><p>{deliveries?.status === 403 ? "Access to delivery history is restricted."
          : "Delivery history could not be loaded."}</p>
          {deliveries?.status !== 403 && <AdminRetryView label="Retry delivery history" />}</div>
          : deliveries.data.items.length === 0 ? <p role="status">{query.has("cursor") ? "No more email deliveries." : Object.values(filters).some(Boolean) ? "No email deliveries match these filters." : "No email deliveries yet."}</p>
          : <div className="table-wrap" role="region" aria-label="Email deliveries" tabIndex={0}>
            <table>
              <thead><tr><th scope="col">Notification</th><th scope="col">Recorded</th>
                <th scope="col">Status</th><th scope="col">Review</th></tr></thead>
              <tbody>{deliveries.data.items.map(item => {
                const href = item.kind === "PAYMENT" ? `/payments/${item.sourceId}` : `/free-trial?id=${item.sourceId}`;
                return <tr key={`${item.kind}-${item.id}`}>
                  <th scope="row">{deliveryKind[item.kind]}</th>
                  <td><time dateTime={item.createdAt}>{date.format(new Date(item.createdAt))}</time></td>
                  <td>{deliveryState[item.state]}</td>
                  <td><Link href={href}>{item.state === "FAILED" && item.kind !== "ENROLLMENT_REMINDER"
                    ? "Review failed email" : "View source record"}</Link></td>
                </tr>;
              })}</tbody>
            </table>
          </div>}
        <nav className="actions" aria-label="Delivery history pages">
          {query.has("cursor") && <Link href={{
            pathname: "/notifications", query: filters, hash: "delivery-history",
          }}>Newest deliveries</Link>}
          {deliveries?.ok && deliveries.data.nextCursor && <Link href={{
            pathname: "/notifications", query: { ...filters, cursor: deliveries.data.nextCursor }, hash: "delivery-history",
          }}>Older deliveries</Link>}
        </nav>
      </section>
    </>
  );
}
