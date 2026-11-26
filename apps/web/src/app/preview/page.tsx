import { AdminShell } from "@/components/admin/AdminShell";
import { HomePreview } from "@/components/admin/HomePreview";

/** Static, unconnected Admin Home UI preview. */
export default function PreviewHomePage(): React.JSX.Element {
  return (
    <AdminShell current="home" basePath="/preview" heading="Home" location="Home">
      <HomePreview basePath="/preview" />
    </AdminShell>
  );
}
