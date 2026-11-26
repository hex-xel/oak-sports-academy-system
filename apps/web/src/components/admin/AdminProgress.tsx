/** Announce active work with a visible label and a decorative progress indicator. */
export function AdminProgress({ label }: { label: string }) {
  return <p className="admin-progress" role="status">{label && <>
    <span className="admin-progress-spinner" aria-hidden="true" />
    {label}
  </>}</p>;
}
