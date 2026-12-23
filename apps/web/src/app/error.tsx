"use client";

import Link from "next/link";

export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  void error;

  return (
    <main className="status-shell">
      <section className="card status-card" aria-labelledby="error-heading">
        <div className="status-wordmark">
          <span className="status-brand">
            Path<em>Fit</em>
          </span>
          <span className="pill pill-clay">
            <span className="pill-dot" />
            Interrupted
          </span>
        </div>

        <span className="section-eyebrow">Temporary Issue</span>
        <h1 id="error-heading" className="status-title">
          Something interrupted this view
        </h1>
        <p className="status-copy">
          Your training ledger remains intact. Pause, retry the view, or step
          back to the Control Room.
        </p>

        <div className="status-actions">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => reset()}
          >
            Try Again
          </button>
          <Link href="/" className="btn btn-secondary">
            Return to Control Room
          </Link>
        </div>
      </section>
    </main>
  );
}
