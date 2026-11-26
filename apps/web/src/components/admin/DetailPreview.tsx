"use client";

import Link from "next/link";
import { AdminBackLink } from "@/components/admin/AdminBackLink";
import { useRef, useState } from "react";
import type { SyntheticRegistration } from "./synthetic-data";

/**
 * Static applicant detail UI preview.
 *
 * Displays synthetic registration data and demonstrates private-document action
 * affordances without loading or linking to real files.
 */
export function DetailPreview({
  registration,
  basePath,
}: {
  registration: SyntheticRegistration;
  basePath: string;
}): React.JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [dialogText, setDialogText] = useState("");

  function openDialog(text: string): void {
    setDialogText(text);
    dialogRef.current?.showModal();
  }

  return (
    <>
      <p>
        <AdminBackLink href={`${basePath}/registrations`}>Back to registrations</AdminBackLink>
      </p>
      <section className="card">
        <div className="top-bar">
          <h2>{registration.name}</h2>
          <span className="badge">{registration.status}</span>
        </div>
        <dl>
          <dt>Student type</dt>
          <dd>{registration.studentType}</dd>
          <dt>Email</dt>
          <dd>{registration.email}</dd>
        </dl>
      </section>

      <section className="card">
        <h2>Personal information</h2>
        <dl>
          <dt>Full name</dt>
          <dd>{registration.name}</dd>
          <dt>Date of birth / age</dt>
          <dd>
            {registration.dateOfBirth} · {registration.ageOnSubmission} on submission
          </dd>
          <dt>Gender</dt>
          <dd>{registration.gender}</dd>
        </dl>
      </section>

      <section className="card">
        <h2>Contact information</h2>
        <dl>
          <dt>Mobile</dt>
          <dd>Synthetic number hidden in preview</dd>
          <dt>Address</dt>
          <dd>{registration.address}</dd>
        </dl>
      </section>

      {registration.guardianName ? (
        <section className="card">
          <h2>Parent / guardian information</h2>
          <dl>
            <dt>Name / relationship</dt>
            <dd>
              {registration.guardianName} · {registration.guardianRelationship}
            </dd>
            <dt>Occupation</dt>
            <dd>{registration.guardianOccupation}</dd>
            <dt>Contact</dt>
            <dd>Synthetic number hidden in preview</dd>
          </dl>
          <p className="muted">Shown for minors. No separate guardian login.</p>
        </section>
      ) : null}

      <section className="card">
        <h2>Photo &amp; identification</h2>
        <div className="fields">
          <div className="doc">
            <h3>2×2 photo</h3>
            <p>Private document</p>
            <button
              type="button"
              className="secondary"
              onClick={() =>
                openDialog(
                  "2×2 photo: this preview contains no Student image. Production opens only an authorized private document.",
                )
              }
            >
              View photo
            </button>
          </div>
          <div className="doc">
            <h3>Valid ID · School ID</h3>
            <p>Private document</p>
            <button
              type="button"
              className="secondary"
              onClick={() =>
                openDialog(
                  "School ID: this preview contains no Student image. Production opens only an authorized private document.",
                )
              }
            >
              View ID
            </button>
          </div>
        </div>
        <p className="muted">
          Production viewing requires authorization and a short-lived link. No real files are
          embedded here.
        </p>
      </section>

      <section className="card">
        <h2>Agreements</h2>
        <dl>
          <dt>Waiver accepted</dt>
          <dd>Yes</dd>
          <dt>Fitness declaration</dt>
          <dd>Yes</dd>
          <dt>Terms / privacy</dt>
          <dd>Yes · registration-2026-11-06</dd>
        </dl>
        <div className="actions">
          <Link href={`${basePath}/free-trial`}>Set Free Trial →</Link>
        </div>
      </section>

      <dialog ref={dialogRef} aria-labelledby="detail-dialog-title">
        <h2 id="detail-dialog-title">Private document</h2>
        <p>{dialogText}</p>
        <p className="muted">UI preview only. No request will be made.</p>
        <form method="dialog">
          <div className="actions">
            <button value="close">Close</button>
          </div>
        </form>
      </dialog>
    </>
  );
}
