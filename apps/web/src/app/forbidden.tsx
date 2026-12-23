import Link from "next/link";

export default function ForbiddenPage() {
  return (
    <main className="status-shell">
      <section className="card status-card" aria-labelledby="forbidden-heading">
        <div className="status-wordmark">
          <span className="status-brand">
            Path<em>Fit</em>
          </span>
          <span className="pill pill-clay">
            <span className="pill-dot" />
            403
          </span>
        </div>

        <span className="section-eyebrow">Restricted</span>
        <h1 id="forbidden-heading" className="status-title">
          Access restricted to the owner
        </h1>
        <p className="status-copy">
          This private Control Room belongs to a single configured owner account
          and cannot be opened with the current identity.
        </p>

        <div className="status-actions">
          <Link href="/" className="btn btn-primary">
            Return to Control Room
          </Link>
        </div>
      </section>
    </main>
  );
}
