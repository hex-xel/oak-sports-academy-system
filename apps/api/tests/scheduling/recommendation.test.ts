import { describe, expect, it } from "vitest";
import { recommendIntervals, type RecommendationSlot } from "../../src/modules/scheduling/recommendation.js";
const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const slot = (number: number, hour: number, fixed = false, weight?: number): RecommendationSlot => ({ id: id(number), version: 1, fixed,
  startsAt: `2026-11-16T${String(hour).padStart(2, "0")}:00:00.000Z`, endsAt: `2026-11-16T${String(hour + 1).padStart(2, "0")}:00:00.000Z`, ...(weight === undefined ? {} : { weight }) });
// Independent exhaustive oracle: enumerate subsets, never use the solver's DP or predecessor search.
function exhaustive(rows: readonly RecommendationSlot[], q: 2 | 3): ReturnType<typeof recommendIntervals> {
  let best: ReturnType<typeof recommendIntervals> = null; let key: string | undefined;
  for (let mask = 0; mask < 2 ** rows.length; mask++) {
    const picks = rows.filter((_, index) => (mask & (1 << index)) !== 0);
    if (picks.length !== q || rows.some(row => row.fixed && !picks.includes(row))) continue;
    if (picks.some((a, index) => picks.slice(0, index).some(b => Date.parse(a.startsAt) < Date.parse(b.endsAt) && Date.parse(b.startsAt) < Date.parse(a.endsAt)))) continue;
    const score = picks.reduce((sum, row) => sum + (row.weight ?? 2), 0);
    const tie = picks.map(row => row.id.toLowerCase()).sort().join(",");
    if (!best || score > best.totalScore || score === best.totalScore && tie < key!) {
      key = tie; best = { totalScore: score, selections: [...picks].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt) || a.id.toLowerCase().localeCompare(b.id.toLowerCase()))
        .map(row => ({ sessionId: row.id.toLowerCase(), version: row.version, fixed: row.fixed })) };
    }
  }
  return best;
}

describe("read-only CC-WIS core correctness", () => {
  it("selects exact2 with neutral weights, back-to-back compatibility and deterministic ID ties", () => {
    const result = recommendIntervals([slot(3, 3), slot(2, 2), slot(1, 1)], 2);
    expect(result).toEqual({ totalScore: 4, selections: [{ sessionId: id(1), version: 1, fixed: false }, { sessionId: id(2), version: 1, fixed: false }] });
  });
  it("preserves fixed assignments and maximizes remaining weighted compatible choices", () => {
    const result = recommendIntervals([slot(1, 1, true), slot(2, 1, false, 3), slot(3, 2, false, 1), slot(4, 3, false, 3)], 2);
    expect(result?.selections.map(row => row.sessionId)).toEqual([id(1), id(4)]); expect(result?.totalScore).toBe(5);
    expect(recommendIntervals([slot(1, 1, true), slot(3, 2), slot(4, 3)], 3)?.selections).toHaveLength(3);
  });
  it("fails exact cardinality and refuses malformed or duplicate slots", () => {
    expect(recommendIntervals([slot(1, 1)], 2)).toBeNull();
    expect(() => recommendIntervals([slot(1, 1), slot(1, 2)], 2)).toThrow(RangeError);
    expect(() => recommendIntervals([{ ...slot(1, 1), weight: 9 }], 2)).toThrow(RangeError);
  });

  it.each([2, 3] as const)("matches exhaustive optimality and tie-breaking for q=%s across deterministic small sets", q => {
    let state = 739391;
    const next = (max: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % max; };
    for (let sample = 0; sample < 160; sample++) {
      const rows = Array.from({ length: next(10) }, (_, index): RecommendationSlot => {
        const start = next(15); const end = start + 1 + next(5);
        return Object.freeze({ id: id(index + 1), version: 1 + next(4), fixed: next(5) === 0,
          startsAt: new Date(Date.UTC(2026, 10, 16, 0, start * 15)).toISOString(),
          endsAt: new Date(Date.UTC(2026, 10, 16, 0, end * 15)).toISOString(), ...(next(4) === 0 ? {} : { weight: 1 + next(3) }) });
      });
      const expected = exhaustive(rows, q); const original = JSON.stringify(rows);
      expect(recommendIntervals(Object.freeze([...rows]), q), `sample ${sample}`).toEqual(expected);
      expect(recommendIntervals([...rows].reverse(), q), `reversed sample ${sample}`).toEqual(expected);
      expect(JSON.stringify(rows)).toBe(original);
    }
  });

  it("keeps the exact fixed set, fails conflicting/excess fixed sets, and handles empty inputs", () => {
    expect(recommendIntervals([], 2)).toBeNull();
    expect(recommendIntervals([slot(1, 1, true), slot(2, 2, true), slot(3, 3, false, 3)], 2)?.selections.map(row => row.sessionId)).toEqual([id(1), id(2)]);
    expect(recommendIntervals([slot(1, 1, true), slot(2, 1, true)], 2)).toBeNull();
    expect(recommendIntervals([slot(1, 1, true), slot(2, 2, true), slot(3, 3, true)], 2)).toBeNull();
    expect(recommendIntervals([slot(1, 1), slot(2, 1), slot(3, 1)], 3)).toBeNull();
  });

  it("breaks ties by the sorted ID set rather than chronological order or input order", () => {
    const rows = [slot(4, 1), slot(1, 2), slot(3, 1), slot(2, 2)];
    expect(recommendIntervals(rows, 2)?.selections.map(row => row.sessionId)).toEqual([id(3), id(1)]);
  });

  it.each([
    { id: "not-a-uuid" }, { startsAt: "not-a-date" }, { startsAt: "2026-11-16T01:00:00Z" },
    { startsAt: "2026-11-16T09:00:00.000+08:00" }, { endsAt: "2026-11-16T01:00:00.000Z" },
    { endsAt: "2026-11-16T00:59:59.999Z" }, { version: 0 }, { version: 1.1 }, { version: 2_147_483_648 },
    { fixed: "true" }, { weight: 0 }, { weight: 4 }, { weight: 1.5 }, { weight: NaN }, { weight: null },
  ])("refuses malformed core data %j", change => {
    expect(() => recommendIntervals([{ ...slot(1, 1), ...change } as unknown as RecommendationSlot], 2)).toThrow(RangeError);
  });

  it("normalizes UUID case and rejects case-insensitive duplicates and invalid cardinality/container", () => {
    const lower = { ...slot(1, 1), id: "abcdefab-0000-4000-8000-000000000001" };
    expect(() => recommendIntervals([lower, { ...lower, id: lower.id.toUpperCase() }], 2)).toThrow(RangeError);
    expect(recommendIntervals([{ ...lower, id: lower.id.toUpperCase() }, slot(2, 2)], 2)?.selections[0]?.sessionId).toBe(lower.id);
    expect(() => recommendIntervals(null as unknown as RecommendationSlot[], 2)).toThrow(RangeError);
    expect(() => recommendIntervals([null] as unknown as RecommendationSlot[], 2)).toThrow(RangeError);
    expect(() => recommendIntervals([], 4 as 2)).toThrow(RangeError);
  });

  it("accepts the 5000 limit and refuses 5001 without silently truncating", () => {
    const rows = Array.from({ length: 5000 }, (_, index) => ({ ...slot(index + 1, 1), weight: 1 + index % 3 }));
    rows[4999] = { ...slot(5000, 2), weight: 3 };
    expect(recommendIntervals(rows, 2)?.totalScore).toBe(6);
    expect(() => recommendIntervals([...rows, slot(5001, 3)], 2)).toThrow(RangeError);
  });
});
