import { AdminShell } from "@/components/admin/AdminShell";
import { RegistrationsPreview } from "@/components/admin/RegistrationsPreview";

/**
 * Admin registrations list UI (unconnected).
 * Uses synthetic data only; real bounded permission-protected API integration is future work.
 */
export default function AdminRegistrationsPage(): React.JSX.Element {
  return (
    <AdminShell
      current="registrations"
      basePath="/admin"
      heading="Registrations"
      location="Registrations"
    >
      <RegistrationsPreview basePath="/admin" />
    </AdminShell>
  );
}
