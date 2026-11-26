import { AdminShell } from "@/components/admin/AdminShell";
import { RegistrationsPreview } from "@/components/admin/RegistrationsPreview";

/** Static, unconnected registrations list UI preview. */
export default function PreviewRegistrationsPage(): React.JSX.Element {
  return (
    <AdminShell
      current="registrations"
      basePath="/preview"
      heading="Registrations"
      location="Registrations"
    >
      <RegistrationsPreview basePath="/preview" />
    </AdminShell>
  );
}
