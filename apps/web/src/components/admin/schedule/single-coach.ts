import type { SchedulingResource } from "@shared/scheduling";

/** Resolve the sole active academy coach only after the complete directory is known. */
export function singleAcademyCoach(coaches: readonly SchedulingResource[], hasMore = false): SchedulingResource | null {
  if (hasMore) return null;
  const active = coaches.filter(coach => coach.active);
  return active.length === 1 ? active[0]! : null;
}
