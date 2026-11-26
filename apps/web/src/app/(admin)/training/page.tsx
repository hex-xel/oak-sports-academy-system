import { ModuleProgressManager } from "@/components/admin/training/ModuleProgressManager";
/** Protected Training workspace; backend independently checks assessment and fee permissions. */
export default async function TrainingPage({ searchParams }: {
  searchParams: Promise<{ section?: string | string[] }>;
}): Promise<React.JSX.Element> {
  const initialFees = (await searchParams).section === "fees";
  return <ModuleProgressManager key={String(initialFees)} initialFees={initialFees} />;
}
