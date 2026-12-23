import Link from "next/link";

export default function NotFoundPage() {
  return (
    <main className="status-shell">
      <section className="card status-card" aria-labelledby="not-found-heading">
        <div className="status-wordmark">
          <span className="status-brand">
            Path<em>Fit</em>
          </span>
          <span className="pill pill-ochre">
            <span className="pill-dot" />
            404
          </span>
        </div>

        <span className="section-eyebrow">Not Found</span>
        <h1 id="not-found-heading" className="status-title">
          This page is not on the path
        </h1>
        <p className="status-copy">
          The view or session you requested does not exist or may have been
          removed. Return calmly to the Control Room.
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
