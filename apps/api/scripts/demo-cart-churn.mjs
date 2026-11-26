import assert from "node:assert/strict";
import { classifyCartDemo, trainCartDemo } from "../../../packages/shared/src/cart-demo.mjs";

const tree = trainCartDemo();
const examples = [{ consecutiveAbsences: 0, remainingSessions: 6 },
  { consecutiveAbsences: 5, remainingSessions: 4 }];
const predictions = examples.map(row => ({ ...row, atRisk: classifyCartDemo(tree, row) }));
assert.deepEqual(predictions.map(row => row.atRisk), [false, true]);
console.log("CART demonstration with synthetic training records");
console.log(JSON.stringify({ tree, predictions }, null, 2));
