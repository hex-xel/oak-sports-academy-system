import { cpus, arch, platform } from "node:os";
import { performance } from "node:perf_hooks";
import { recommendIntervals, type RecommendationSlot } from "../src/modules/scheduling/recommendation.js";

// Owner-run, offline synthetic benchmark. No env files, DB, network, writes or native codecs.
const samples = 30; const warmups = 5;
const results = [];
for (const size of [100, 1000, 5000]) for (const q of [2, 3] as const) for (const workload of ["neutral", "weighted-fixed"] as const) {
  // Deterministic overlapping alternatives with room for q; allocation is outside timing.
  const slots: RecommendationSlot[] = Array.from({ length: size }, (_, index) => {
    const minute = (index * 37) % 6500;
    return { id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`, version: 1,
      startsAt: new Date(Date.UTC(2026, 10, 16, 0, minute)).toISOString(),
      endsAt: new Date(Date.UTC(2026, 10, 16, 0, minute + 45 + index % 90)).toISOString(),
      fixed: workload === "weighted-fixed" && index === 0, ...(workload === "neutral" ? {} : { weight: 1 + index % 3 }) };
  });
  for (let index = 0; index < warmups; index++) recommendIntervals(slots, q);
  const timings: number[] = [];
  for (let index = 0; index < samples; index++) {
    const started = performance.now(); const result = recommendIntervals(slots, q); const elapsed = performance.now() - started;
    if (!result || result.selections.length !== q || (workload === "weighted-fixed" && !result.selections.some(row => row.fixed))) throw new Error("Synthetic benchmark invariant failed.");
    timings.push(elapsed);
  }
  timings.sort((a, b) => a - b);
  const round = (number: number) => Number(number.toFixed(3));
  const p95 = timings[Math.ceil(samples * 0.95) - 1]!;
  results.push({ candidates: size, q, workload, samples, medianMs: round((timings[14]! + timings[15]!) / 2),
    p95Ms: round(p95), maxMs: round(timings[samples - 1]!), target250ms: size === 5000 ? timings[samples - 1]! < 250 : null });
}
console.log(JSON.stringify({ measuredAt: new Date().toISOString(), node: process.version,
  platform: platform(), arch: arch(), cpu: cpus()[0]?.model ?? "unknown", logicalCpus: cpus().length,
  measurement: "Solver validation, sort, predecessor lookup, DP and reconstruction only; fixture generation, DB filtering, HTTP and UI excluded",
  warmups, results }, null, 2));
if (results.some(row => row.target250ms === false)) process.exitCode = 1;
