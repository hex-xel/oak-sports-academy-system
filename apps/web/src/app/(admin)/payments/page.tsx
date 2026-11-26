import { PaymentsManager } from "@/components/admin/PaymentsManager";

/** Authenticated Admin reconciliation list; layout verifies the current session, API enforces permission. */
export default function PaymentsPage(): React.JSX.Element {
  return <PaymentsManager />;
}
