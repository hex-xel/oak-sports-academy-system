import { AdminBackLink } from "@/components/admin/AdminBackLink";
import { RegistrationDetailManager } from "@/components/admin/RegistrationDetailManager";

/**
 * Administrator Registration Detail View.
 *
 * Security & RLS guarantees:
 * - Read access guarded by Admin session.
 * - Sensitive credentials (passwordHash, tokenHash, objectKey) are never exposed.
 * - Document slots provide short-lived authenticated signed URLs on explicit action.
 */
export default async function RegistrationDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<React.JSX.Element> {
  const { id } = await params;

  return (
    <>
      <AdminBackLink href="/registrations">Back to Registrations</AdminBackLink>
      <div className="top-bar">
        <div>
          <small>Administrator / Registrations / Detail</small>
          <h1>Registration detail</h1>
        </div>
        <span className="badge">Administrator</span>
      </div>

      <RegistrationDetailManager applicationId={id} />
    </>
  );
}
