import { adminFetch } from "../../../lib/admin-fetch";

/** Check the actual interval before presenting a save; commit still enforces concurrent changes. */
export async function checkAssessmentConflicts(startsAt: string, endsAt: string, kind: "assessment" | "training" | "trial-move"): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const response = await adminFetch(`/api/admin/assessment-conflicts?${new URLSearchParams({ startsAt, endsAt })}`, { signal: controller.signal });
    if (!response.ok) throw new Error("Could not check assessment conflicts. Refresh and retry before saving.");
    const result = await response.json() as { assessment: boolean; training: boolean };
    if (typeof result.assessment !== "boolean" || typeof result.training !== "boolean") throw new Error("Could not check assessment conflicts. Refresh and retry before saving.");
    if (kind === "trial-move" ? result.assessment||result.training : kind === "training" ? result.assessment : result.training) throw new Error("This time overlaps a trial assessment or training class. Choose another time.");
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Conflict check timed out. Check your connection and retry.");
    throw error;
  } finally { clearTimeout(timer); }
}
