import { notFound } from "next/navigation";
import { PaymentsManager } from "@/components/admin/PaymentsManager";

/** Render one UUID-targeted Admin review, keyed to prevent retained state after navigation. No business mutation. */
export default async function PaymentPage({ params }: { params: Promise<{ id: string }> }): Promise<React.JSX.Element> {
  const { id } = await params;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) notFound();
  return <PaymentsManager key={id} paymentId={id} />;
}
