import { AdminProgress } from "@/components/admin/AdminProgress";

/** Indicate progress inside the persistent Training layout. */
export default function BeltEvaluationsLoading(): React.JSX.Element {
  return <AdminProgress label="Loading belt evaluation applications…" />;
}
