"use client";

import { useEffect, useRef, useState } from "react";
import { AdminBackLink } from "@/components/admin/AdminBackLink";
import { cartDemoSampleCount, classifyCartDemo, trainCartDemo } from "@shared/cart-demo.mjs";

function suggestedFollowUp(atRisk: boolean): string {
  return atRisk
    ? "Check in with the student about missed classes and ask if they need help getting back on schedule."
    : "Keep monitoring attendance during regular check-ins.";
}
type Tree = ReturnType<typeof trainCartDemo>;

const demoStudents = [
  { name: "Demo Student A", grantedSessions: 10, attendance: ["present", "absent", "present", "present"] },
  { name: "Demo Student B", grantedSessions: 10, attendance: ["present", "absent", "absent", "absent", "absent", "absent"] },
  { name: "Demo Student C", grantedSessions: 10, attendance: ["present", "present", "present", "present", "present", "present", "present", "absent", "absent"] },
] as const;

function decisionPath(tree: Tree, row: { consecutiveAbsences: number; remainingSessions: number }): string[] {
  const steps: string[] = [];
  let node = tree;
  while (!("atRisk" in node)) {
    const passed = row[node.feature] <= node.threshold;
    const cutoff = Math.floor(node.threshold);
    const count = row[node.feature];
    const comparison = passed ? "within" : "above";
    if (node.feature === "consecutiveAbsences") {
      steps.push(count === 0
        ? `The student hasn’t missed any sessions in a row. This is within the ${cutoff}-session cutoff for this check.`
        : `The student missed ${count} ${count === 1 ? "session" : "sessions"} in a row. This is ${comparison} the ${cutoff}-session cutoff for this check.`);
    } else {
      steps.push(`The student has ${count} ${count === 1 ? "session" : "sessions"} left. This is ${comparison} the ${cutoff}-session cutoff for this check.`);
    }
    node = passed ? node.left : node.right;
  }
  return steps;
}
 
function TreeBranch({ node }: { node: Tree }): React.JSX.Element {
  if ("atRisk" in node) {
    return <div>{node.atRisk ? "At risk" : "Low risk"} ({node.samples} synthetic training records)</div>;
  }
  const cutoff = Math.floor(node.threshold);
  const sessions = cutoff === 1 ? "session" : "sessions";
  const question = node.feature === "consecutiveAbsences"
    ? `Has the student missed ${cutoff} or fewer ${sessions} in a row?`
    : `Does the student have ${cutoff} or fewer ${sessions} left?`;
  return (
    <div>
      <strong>{question}</strong>
      <ul>
        <li><strong>Yes</strong><TreeBranch node={node.left} /></li>
        <li><strong>No</strong><TreeBranch node={node.right} /></li>
      </ul>
    </div>
  );
}

/** Run the synthetic CART training and classification demonstration in Admin web. */
export default function CartPrototypePage(): React.JSX.Element {
  const [demoTree] = useState(trainCartDemo);
  const [absences, setAbsences] = useState("0");
  const [remaining, setRemaining] = useState("6");
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const [result, setResult] = useState<{ tree: Tree; atRisk: boolean; absences: number; remaining: number } | null>(null);

  useEffect(() => {
    if (result) resultHeading.current?.focus();
  }, [result]);

  return (
    <>
        <AdminBackLink href="/students/churn-risk">Back to Churn Risk</AdminBackLink>
      <div className="top-bar">
        <div><small>Administrator / Students</small><h1>Churn Risk</h1></div>
      </div>
      <section className="card" aria-labelledby="churn-demo">
        <h2 id="churn-demo">Synthetic student risk</h2>
        <p className="muted">Demo data only. The table uses synthetic attendance and package histories separate from the {cartDemoSampleCount} synthetic training records.</p>
        <div className="table-wrap" role="region" aria-label="Synthetic student risk table" tabIndex={0}>
          <table>
            <thead><tr><th scope="col">Student</th><th scope="col">Consecutive absences</th>
              <th scope="col">Remaining sessions</th><th scope="col">Classification</th><th scope="col">Explanation</th></tr></thead>
            <tbody>{demoStudents.map(student => {
              let consecutiveAbsences = 0;
              for (const mark of student.attendance) {
                consecutiveAbsences = mark === "absent" ? consecutiveAbsences + 1 : 0;
              }
              const remainingSessions = student.grantedSessions - student.attendance.length;
              const row = { consecutiveAbsences, remainingSessions };
              const atRisk = classifyCartDemo(demoTree, row);
              return (
                <tr key={student.name}>
                  <th scope="row">{student.name}</th><td>{consecutiveAbsences}</td><td>{remainingSessions}</td>
                  <td><strong>{atRisk ? "At risk" : "Low risk"}</strong></td>
                  <td><details>
                    <summary>Why this result?</summary>
                    <ol>{decisionPath(demoTree, row).map(step => <li key={step}>{step}</li>)}</ol>
                    <p><strong>Suggested follow-up</strong> {suggestedFollowUp(atRisk)}</p>
                  </details></td>
                </tr>
              );
            })}</tbody>
          </table>
        </div>
      </section>
      <section className="card" aria-labelledby="cart-inputs" style={{ marginTop: 24 }}>
        <h2 id="cart-inputs">Try a scenario</h2>
        <p className="muted">The prototype learns from {cartDemoSampleCount} synthetic records. Real student risk predictions require historical data and validation.</p>
        <form onSubmit={event => {
          event.preventDefault();
          if (!absences.trim() || !remaining.trim()) return;
          const row = { consecutiveAbsences: Number(absences), remainingSessions: Number(remaining) };
          if (Object.values(row).some(value => !Number.isSafeInteger(value) || value < 0)) return;
          const tree = trainCartDemo();
          setResult({ tree, atRisk: classifyCartDemo(tree, row), absences: row.consecutiveAbsences, remaining: row.remainingSessions });
        }}>
          <div className="fields">
            <label>Consecutive absences<input type="number" min={0} step={1} required value={absences} onChange={event => setAbsences(event.target.value)} /></label>
            <label>Remaining sessions<input type="number" min={0} step={1} required value={remaining} onChange={event => setRemaining(event.target.value)} /></label>
          </div>
          <div className="actions"><button type="submit">Check churn risk</button></div>
        </form>
      </section>
      {result && (
        <section className="card" aria-labelledby="cart-result" style={{ marginTop: 24 }}>
          <h2 id="cart-result" ref={resultHeading} tabIndex={-1}>Risk result</h2>
          <p role="status"><strong className="badge">{result.atRisk ? "At risk" : "Low risk"}</strong></p>
          <p>{result.absences} consecutive absences · {result.remaining} remaining sessions</p>
          <h3>Why this result?</h3>
          <ol>{decisionPath(result.tree, {
            consecutiveAbsences: result.absences, remainingSessions: result.remaining,
          }).map(step => <li key={step}>{step}</li>)}</ol>
          <h3>Suggested follow-up</h3>
          <p>{suggestedFollowUp(result.atRisk)}</p>
          <details>
            <summary>Show all model rules</summary>
            <TreeBranch node={result.tree} />
          </details>
        </section>
      )}
    </>
  );
}
