"use client";

import { useActionState, useId, useRef } from "react";
import { AdminProgress } from "@/components/admin/AdminProgress";
import { markBeltApplicationReviewed } from "./actions";

/** Confirm and submit a review inside the Training workspace. */
export function ReviewApplication({ id, studentName }: { id: string; studentName: string }): React.JSX.Element {
  const [error, action, pending] = useActionState(markBeltApplicationReviewed.bind(null, id), null);
  const titleId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  return (
    <>
      <button ref={trigger} type="button" className="secondary" aria-haspopup="dialog"
        aria-label={`Mark application for ${studentName} as reviewed`}
        onClick={() => {
          dialog.current?.showModal();
          cancel.current?.focus();
        }}>
        Mark reviewed
      </button>
      <dialog ref={dialog} aria-labelledby={titleId} onClose={() => trigger.current?.focus()}
        onCancel={event => { if (pending) event.preventDefault(); }}>
        <form className="module-stack" action={action}>
          <h2 id={titleId}>Mark application as reviewed?</h2>
          <p>{studentName}’s application will leave the pending review list.</p>
          <input type="hidden" name="confirmed" value="true" />
          <AdminProgress label={pending ? "Saving review…" : ""} />
          {error && !pending && <p role="alert">{error}</p>}
          <div className="module-actions">
            <button ref={cancel} type="button" className="secondary" disabled={pending}
              onClick={() => dialog.current?.close()}>Cancel</button>
            <button type="submit" disabled={pending}>Confirm review</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
