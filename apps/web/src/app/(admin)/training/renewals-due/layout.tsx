import { TrainingQueueLayout } from "@/components/admin/training/TrainingQueueLayout";

/** Preserve Training navigation while due renewals load. */
export default function DueRenewalsLayout({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <TrainingQueueLayout active="/training/renewals-due">{children}</TrainingQueueLayout>;
}
