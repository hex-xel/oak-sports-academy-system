import assert from "node:assert/strict";
import { boundary, examples, expiredAt, reviewEligibility } from "../../../packages/shared/src/enrollment-retention-demo.mjs";

console.log("Synthetic enrollment retention rehearsal");
for (const { label, expected, ...example } of examples) {
  const result = reviewEligibility({ now: boundary, effectiveExpiry: expiredAt, ...example });
  assert.equal(result, expected, label);
  console.log(`${label} — ${result}`);
}
