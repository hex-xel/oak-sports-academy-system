import { TrainingQueueLayout } from "@/components/admin/training/TrainingQueueLayout";

/** Preserve Training navigation while the pending application queue loads. */
export default function BeltEvaluationsLayout({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <TrainingQueueLayout active="/training/belt-evaluations">{children}</TrainingQueueLayout>;
}
