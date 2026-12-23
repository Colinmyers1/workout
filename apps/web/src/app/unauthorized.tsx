import Link from "next/link";

export default function UnauthorizedPage() {
  return (
    <main className="status-shell">
      <section
        className="card status-card"
        aria-labelledby="unauthorized-heading"
      >
        <div className="status-wordmark">
          <span className="status-brand">
            Path<em>Fit</em>
          </span>
          <span className="pill pill-ochre">
            <span className="pill-dot" />
            401
          </span>
        </div>

        <span className="section-eyebrow">Private Access</span>
        <h1 id="unauthorized-heading" className="status-title">
          Private Tailscale identity required
        </h1>
        <p className="status-copy">
          PathFit listens only on your local Mac mini and verifies ownership
          through Tailscale Serve. Open this address from an authorized device
          on your private tailnet.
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
