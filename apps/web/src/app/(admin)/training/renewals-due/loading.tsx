import { AdminProgress } from "@/components/admin/AdminProgress";

/** Announce the renewal queue load inside Training. */
export default function DueRenewalsLoading(): React.JSX.Element {
  return <AdminProgress label="Loading due renewals…" />;
}
