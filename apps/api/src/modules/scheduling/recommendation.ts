/** Validated interval input for the native-free CC-WIS core; missing internal weights use neutral2. */
export type RecommendationSlot = Readonly<{ id: string; version: number; startsAt: string; endsAt: string; fixed: boolean; weight?: number }>;
type Slot = RecommendationSlot & { start: number; end: number; weight: number };
type Choice = { score: number; picks: readonly Slot[]; tie: string };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const overlap = (a: Slot, b: Slot) => a.start < b.end && b.start < a.end;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function better(a: Choice | null, b: Choice | null): Choice | null {
  if (!a) return b; if (!b) return a;
  return a.score > b.score || a.score === b.score && a.tie <= b.tie ? a : b;
}

/**
 * Solve exact-cardinality weighted interval scheduling while preserving every fixed interval.
 * @param input Up to5000 unique canonical intervals; upstream verifies business eligibility.
 * @param targetCount Saved frequency2/3, never a Student-supplied preference score.
 * @returns Selected ID/version/fixed flags and score, or null when no exact solution exists.
 * @throws RangeError for malformed IDs/times/versions/weights/duplicate identities or size/frequency.
 * @remarks Pure; no clock, database, auth, writes or dependencies. O(n log n+nq) time/O(nq) space
 * for bounded q. Equal scores choose the lexicographically smallest sorted-ID set.
 */
export function recommendIntervals(input: readonly RecommendationSlot[], targetCount: 2 | 3): {
  selections: readonly { sessionId: string; version: number; fixed: boolean }[]; totalScore: number;
} | null {
  const invalid = (): never => { throw new RangeError("Invalid scheduling recommendation input."); };
  if (![2, 3].includes(targetCount) || !Array.isArray(input) || input.length > 5000) return invalid();
  const seen = new Set<string>();
  const slots: Slot[] = input.map(row => {
    if (!row || typeof row.id !== "string" || !uuid.test(row.id) || typeof row.startsAt !== "string" || typeof row.endsAt !== "string") return invalid();
    const start = Date.parse(row.startsAt); const end = Date.parse(row.endsAt); const id = row.id.toLowerCase(); const weight = row.weight === undefined ? 2 : row.weight;
    if (seen.has(id) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start ||
      new Date(start).toISOString() !== row.startsAt || new Date(end).toISOString() !== row.endsAt ||
      !Number.isInteger(row.version) || row.version < 1 || row.version > 2_147_483_647 || typeof row.fixed !== "boolean" || ![1, 2, 3].includes(weight)) return invalid();
    seen.add(id); return { ...row, id, start, end, weight };
  });
  const fixed = slots.filter(row => row.fixed); if (fixed.length > targetCount || fixed.some((row, index) => fixed.slice(0, index).some(other => overlap(row, other)))) return null;
  const optional = slots.filter(row => !row.fixed && fixed.every(other => !overlap(row, other)))
    .sort((a, b) => a.end - b.end || a.start - b.start || compare(a.id, b.id));
  const needed = targetCount - fixed.length;
  const dp: Array<Array<Choice | null>> = Array.from({ length: optional.length + 1 }, () => Array<Choice | null>(needed + 1).fill(null));
  for (const row of dp) row[0] = { score: 0, picks: [], tie: "" };
  for (let index = 1; index <= optional.length; index++) {
    const current = optional[index - 1]!;
    let low = 0; let high = index - 1;
    while (low < high) { const mid = Math.floor((low + high) / 2); if (optional[mid]!.end <= current.start) low = mid + 1; else high = mid; }
    // low is the number of earlier intervals ending at/before this start.
    for (let count = 1; count <= needed; count++) {
      const previous = dp[low]![count - 1];
      const picks = previous ? [...previous.picks, current] : null;
      const take = previous && picks ? { score: previous.score + current.weight, picks, tie: picks.map(row => row.id).sort(compare).join(",") } : null;
      dp[index]![count] = better(dp[index - 1]![count] ?? null, take);
    }
  }
  const choice = dp[optional.length]![needed]; if (!choice) return null;
  const picks = [...fixed, ...choice.picks].sort((a, b) => a.start - b.start || compare(a.id, b.id));
  return { selections: picks.map(row => ({ sessionId: row.id, version: row.version, fixed: row.fixed })), totalScore: choice.score + fixed.reduce((sum, row) => sum + row.weight, 0) };
}
