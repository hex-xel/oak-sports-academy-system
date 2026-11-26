"use client";

import { adminFetch } from "../../lib/admin-fetch";

import { useRef, useState, type FormEvent } from "react";
import type { AdminRegistrationDetail } from "@shared/index";

type Props = {
  applicationId: string;
  profile: AdminRegistrationDetail["profile"];
  onSaved: (detail: AdminRegistrationDetail) => void;
};

/** Edits locked identity fields from Registration details and preserves the draft if saving fails. */
export function RegistrationIdentityCorrection({ applicationId, profile, onSaved }: Props) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const inFlight = useRef(false);
  const expected = {
    firstName: profile.firstName, middleName: profile.middleName ?? "",
    surname: profile.surname, gender: profile.gender, dateOfBirth: profile.dateOfBirth.slice(0, 10),
  };

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const fields = new FormData(event.currentTarget);
    const identity = Object.fromEntries(fields);
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const response = await adminFetch(`/api/admin/registrations/${applicationId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected, identity }),
      });
      if (!response.ok) {
        setError(response.status === 409
          ? "Another Admin changed this record. Reload the page and review the latest information before saving."
          : response.status === 400 || response.status === 422
            ? "Check the names and date of birth. Corrections that make the student a minor require guardian information on file."
            : response.status === 401 || response.status === 403
              ? "Your session does not allow this action. Sign in again to continue."
              : "The correction could not be confirmed. Try again or reload the record to check the saved information.");
        return;
      }
      onSaved(await response.json() as AdminRegistrationDetail);
      setEditing(false);
      setSaved(true);
    } catch {
      setError("The correction could not be confirmed. Check your connection and try again.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  if (!editing) return <>
    {saved && <p className="notice success" role="status">Personal information saved.</p>}
    <button type="button" className="secondary" onClick={() => {
      setSaved(false);
      setError("");
      setEditing(true);
    }}>Correct personal information</button>
  </>;

  return <form onSubmit={save} aria-label="Correct personal information" aria-busy={busy}>
    <fieldset disabled={busy}>
      <legend>Correct personal information</legend>
      <label>First name<input name="firstName" required maxLength={100} defaultValue={expected.firstName} /></label>
      <label>Middle name<input name="middleName" maxLength={100} defaultValue={expected.middleName} /></label>
      <label>Surname<input name="surname" required maxLength={100} defaultValue={expected.surname} /></label>
      <label>Gender<select name="gender" defaultValue={expected.gender}>
        <option value="male">Male</option>
        <option value="female">Female</option>
      </select></label>
      <label>Date of birth<input name="dateOfBirth" type="date" required defaultValue={expected.dateOfBirth} /></label>
    </fieldset>
    {error && <p className="notice error" role="alert">{error}</p>}
    <div className="actions">
      <button type="submit" disabled={busy}>{busy ? "Saving correction…" : "Save correction"}</button>
      <button type="button" className="secondary" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
    </div>
  </form>;
}
