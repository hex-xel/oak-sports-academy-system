"use client";

import { FormEvent, useId, useRef, useState } from "react";

/**
 * Static Free Trial / assessment decision UI preview.
 *
 * Renders schedule and decision confirmation affordances without mutating state
 * or calling APIs. Production must enforce server-side authorization, state
 * transitions, and truthful email delivery outcomes.
 */
export function TrialPreview(): React.JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [dialogText, setDialogText] = useState("");
  const [category, setCategory] = useState("Upcoming");
  const categoryId = useId();
  const dateId = useId();
  const timeId = useId();
  const durationId = useId();
  const capacityId = useId();

  function openDialog(text: string): void {
    setDialogText(text);
    dialogRef.current?.showModal();
  }

  function onSchedule(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = event.currentTarget;
    const date = (form.elements.namedItem("trial-date") as HTMLInputElement).value;
    const time = (form.elements.namedItem("trial-time") as HTMLInputElement).value;
    const duration = (form.elements.namedItem("duration") as HTMLInputElement).value;
    const capacity = (form.elements.namedItem("capacity") as HTMLInputElement).value;
    openDialog(
      `Schedule Alex Sample on ${date} at ${time} (Asia/Manila), for ${duration} minutes, capacity ${capacity}? Production must validate availability and capacity before saving.`,
    );
  }

  return (
    <>
      <section className="card">
        <h2>Free Trial</h2>
        <label htmlFor={categoryId}>Category</label>
        <select id={categoryId} value={category} onChange={(e) => setCategory(e.target.value)}>
          <option>Upcoming</option>
          <option>Waiting for result</option>
        </select>
        <p className="muted">
          Preview Student: Alex Sample. “Waiting for result” is a trial category, not a
          registration status. Selected: {category}.
        </p>
      </section>

      <section className="card">
        <h2>Set trial schedule</h2>
        <p>Dates and times use Asia/Manila (UTC+08:00).</p>
        <form onSubmit={onSchedule}>
          <div className="fields">
            <div>
              <label htmlFor={dateId}>Date</label>
              <input id={dateId} name="trial-date" type="date" required />
            </div>
            <div>
              <label htmlFor={timeId}>Time</label>
              <input id={timeId} name="trial-time" type="time" required />
            </div>
            <div>
              <label htmlFor={durationId}>Duration (minutes)</label>
              <input id={durationId} name="duration" type="number" min={1} step={1} required />
            </div>
            <div>
              <label htmlFor={capacityId}>Session capacity</label>
              <input id={capacityId} name="capacity" type="number" min={1} max={10} step={1} required />
            </div>
          </div>
          <div className="actions">
            <button type="submit">Review schedule</button>
          </div>
        </form>
        <div className="notice">
          <strong>Schedule email: Pending</strong>
          <p>Saving a schedule and sending its email are separate outcomes.</p>
          <button
            type="button"
            className="secondary"
            onClick={() =>
              openDialog(
                "Retry the failed schedule email? Production retries only the current saved schedule.",
              )
            }
          >
            Preview failed-email retry
          </button>
        </div>
      </section>

      <section className="card">
        <h2>Assessment result</h2>
        <p>
          Available after a trial is scheduled. Approval enables Student login; enrollment and
          payment remain separate. No enrollment activation or deadline deletion occurs here.
        </p>
        <div className="actions">
          <button
            type="button"
            className="gold"
            onClick={() =>
              openDialog(
                "Approve Alex Sample after assessment? This will enable Student login and request a result email. It will not enroll the student.",
              )
            }
          >
            Preview Approve
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() =>
              openDialog(
                "Reject Alex Sample after assessment? Student login will remain unavailable and a result email will be requested.",
              )
            }
          >
            Preview Reject
          </button>
        </div>
        <p className="muted">
          Decision controls demonstrate confirmation only; they do not change a record.
        </p>
      </section>

      <details>
        <summary>Trial and decision states</summary>
        <p>
          Saving: “Saving schedule…” / “Recording decision…” with duplicate actions disabled.
          Conflict: “This application has changed. Reload its details before continuing.” Email
          failed: preserve saved schedule/decision, show Failed and Retry email. Sent means
          provider acceptance, not guaranteed inbox receipt.
        </p>
      </details>

      <dialog ref={dialogRef} aria-labelledby="dialog-title">
        <h2 id="dialog-title">Review action</h2>
        <p>{dialogText}</p>
        <p className="muted">UI preview only. No request will be made.</p>
        <form method="dialog">
          <div className="actions">
            <button className="secondary" value="cancel">
              Cancel
            </button>
            <button value="confirm">Confirm preview</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
