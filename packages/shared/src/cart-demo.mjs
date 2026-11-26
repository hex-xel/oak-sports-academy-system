/** @typedef {{atRisk: boolean, samples: number} | {feature: "consecutiveAbsences" | "remainingSessions", threshold: number, left: CartTree, right: CartTree}} CartTree */

/** @type {Array<"consecutiveAbsences" | "remainingSessions">} */
const features = ["consecutiveAbsences", "remainingSessions"];
const samples = [
  [0, 8, 0], [0, 2, 0], [1, 0, 0], [1, 5, 0],
  [2, 6, 0], [2, 1, 1], [3, 2, 1], [3, 5, 0],
  [4, 5, 1], [5, 3, 1], [5, 7, 1], [6, 1, 1],
].map(([consecutiveAbsences, remainingSessions, churned]) =>
  ({ consecutiveAbsences, remainingSessions, churned }));

function gini(rows) {
  const rate = rows.filter(row => row.churned).length / rows.length;
  return 2 * rate * (1 - rate);
}

function train(rows, depth = 0) {
  const positive = rows.filter(row => row.churned).length;
  const leaf = { atRisk: positive > rows.length / 2, samples: rows.length };
  const impurity = gini(rows);
  if (depth === 3 || rows.length < 4 || impurity === 0) return leaf;

  let best;
  for (const feature of features) {
    const values = [...new Set(rows.map(row => row[feature]))].sort((a, b) => a - b);
    for (let index = 1; index < values.length; index++) {
      const threshold = (values[index - 1] + values[index]) / 2;
      const left = rows.filter(row => row[feature] <= threshold);
      const right = rows.filter(row => row[feature] > threshold);
      if (left.length < 2 || right.length < 2) continue;
      const gain = impurity - (left.length * gini(left) + right.length * gini(right)) / rows.length;
      if (gain > (best?.gain ?? 0) + 1e-12) best = { feature, threshold, gain, left, right };
    }
  }
  if (!best) return leaf;
  return { feature: best.feature, threshold: best.threshold,
    left: train(best.left, depth + 1), right: train(best.right, depth + 1) };
}

/**
 * Classify one synthetic example by following the learned splits.
 * @param {CartTree} tree Learned tree.
 * @param {Record<"consecutiveAbsences" | "remainingSessions", number>} row Example inputs.
 * @returns {boolean} Prototype risk classification.
 */
export function classifyCartDemo(tree, row) {
  if ("atRisk" in tree) return tree.atRisk;
  return classifyCartDemo(row[tree.feature] <= tree.threshold ? tree.left : tree.right, row);
}

/**
 * Fit the prototype to the bundled synthetic training records.
 * @returns {CartTree} A Gini-based tree with a maximum depth of three.
 */
export function trainCartDemo() {
  return train(samples);
}

/** Number of synthetic labeled training records used by the demo. */
export const cartDemoSampleCount = samples.length;
