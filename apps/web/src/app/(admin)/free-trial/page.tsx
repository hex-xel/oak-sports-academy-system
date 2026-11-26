import { FreeTrialManager } from "@/components/admin/FreeTrialManager";

/**
 * Administrator Free Trial Coordinator & Assessment Decision Screen.
 *
 * Responsibilities:
 * - Coordinates free trial scheduling with explicit date, time, duration, and capacity.
 * - Enforces Asia/Manila timezone alignment.
 * - Gates Approve and Reject decisions behind scheduled assessment existence.
 * - Displays truthful delivery state for notifications with explicit retry.
 * - Guarantees optimistic concurrency (version checks) and confirmation dialogs.
 */
export default async function FreeTrialPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string; queue?: string | string[] }>;
}): Promise<React.JSX.Element> {
  const { id, queue } = await searchParams;
  const initialQueue = queue === "upcoming" || queue === "waiting_result" ? queue : "all";

  return (
    <>
      <div className="top-bar">
        <div>
          <small>Administrator / Free Trial</small>
          <h1>Free Trial</h1>
        </div>
        <span className="badge">Administrator</span>
      </div>

      <FreeTrialManager key={initialQueue} initialApplicationId={id} initialQueue={initialQueue} />
    </>
  );
}
