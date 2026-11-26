import Link from "next/link";

/**
 * Static Admin Home UI preview.
 *
 * Shows review shortcuts using synthetic counts and honest unavailable-feature
 * messaging. No enrollment/payment/session values are fabricated.
 */
export function HomePreview({ basePath }: { basePath: string }): React.JSX.Element {
  return (
    <>
      <p className="muted">Review applications and coordinate trial assessments.</p>
      <div className="grid">
        <Link className="card" href={`${basePath}/registrations`}>
          <h2>Awaiting review</h2>
          <div className="number">1</div>
          <p>View registrations</p>
        </Link>
        <Link className="card" href={`${basePath}/free-trial`}>
          <h2>Upcoming trials</h2>
          <div className="number">1</div>
          <p>View free trials</p>
        </Link>
        <Link className="card" href={`${basePath}/free-trial`}>
          <h2>Awaiting results</h2>
          <div className="number">0</div>
          <p>Review assessments</p>
        </Link>
      </div>
      <div className="notice">
        Enrollment deadlines, payments, renewals and today&apos;s sessions are not connected in
        this feature. No fabricated counts are shown.
      </div>
    </>
  );
}
