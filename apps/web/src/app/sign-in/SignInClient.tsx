"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Loader2 } from "lucide-react";
import { authClient } from "@/lib/auth-client";

interface SignInClientProps {
  callbackURL: string;
  devEmailEnabled: boolean;
}

export function SignInClient({
  callbackURL,
  devEmailEnabled,
}: SignInClientProps) {
  const router = useRouter();
  const [vercelLoading, setVercelLoading] = useState(false);
  const [emailLoading, setEmailLoading] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [mode, setMode] = useState<"sign-in" | "sign-up">("sign-in");
  const [error, setError] = useState<string | null>(null);

  async function handleVercelSignIn() {
    setError(null);
    setVercelLoading(true);
    try {
      const result = await authClient.signIn.social({
        provider: "vercel",
        callbackURL,
      });
      if (result?.error) {
        setError(result.error.message ?? "Vercel sign-in could not be started.");
        setVercelLoading(false);
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Unable to reach authentication service."
      );
      setVercelLoading(false);
    }
  }

  async function handleEmailSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setEmailLoading(true);
    try {
      const trimmed = email.trim();
      const result =
        mode === "sign-in"
          ? await authClient.signIn.email({
              email: trimmed,
              password,
              callbackURL,
            })
          : await authClient.signUp.email({
              email: trimmed,
              password,
              name: trimmed.split("@")[0] || "PathFit Owner",
              callbackURL,
            });

      if (result?.error) {
        setError(result.error.message ?? "Authentication failed.");
        setEmailLoading(false);
        return;
      }

      router.push(callbackURL);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed.");
      setEmailLoading(false);
    }
  }

  return (
    <main className="signin-shell">
      <div className="card signin-card">
        <div className="signin-wordmark">
          <span className="signin-brand">
            Path<em>Fit</em>
          </span>
          <span className="section-eyebrow">Private Coach</span>
        </div>

        <h1 className="signin-title">Begin with stillness and measure.</h1>
        <p className="signin-epigraph">
          Access is locked to the configured PathFit owner. Your Garmin telemetry,
          90-day objectives, and morning sessions live in one private room.
        </p>

        {error ? (
          <div className="form-error" role="alert" style={{ marginBottom: 18 }}>
            {error}
          </div>
        ) : null}

        <button
          type="button"
          className="btn btn-primary btn-lg"
          style={{ width: "100%" }}
          onClick={handleVercelSignIn}
          disabled={vercelLoading || emailLoading}
        >
          {vercelLoading ? (
            <Loader2 size={16} className="spin" aria-hidden="true" />
          ) : (
            <svg
              width="14"
              height="14"
              viewBox="0 0 76 65"
              fill="currentColor"
              aria-hidden="true"
            >
              <path d="M37.5274 0L75.0548 65H0L37.5274 0Z" />
            </svg>
          )}
          <span>Sign in with Vercel</span>
          {!vercelLoading ? <ArrowRight size={15} aria-hidden="true" /> : null}
        </button>

        {devEmailEnabled ? (
          <>
            <div className="signin-divider">Local Dev Email</div>
            <form className="field-stack" onSubmit={handleEmailSubmit}>
              <div>
                <label htmlFor="dev-email" className="field-label">
                  Email
                </label>
                <input
                  id="dev-email"
                  type="email"
                  required
                  autoComplete="email"
                  className="field-input"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="owner@example.com"
                />
              </div>

              <div>
                <label htmlFor="dev-password" className="field-label">
                  Password
                </label>
                <input
                  id="dev-password"
                  type="password"
                  required
                  minLength={8}
                  autoComplete={
                    mode === "sign-in" ? "current-password" : "new-password"
                  }
                  className="field-input"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>

              <button
                type="submit"
                className="btn btn-secondary"
                style={{ width: "100%" }}
                disabled={emailLoading || vercelLoading}
              >
                {emailLoading ? <Loader2 size={15} className="spin" aria-hidden="true" /> : null}
                <span>
                  {mode === "sign-in"
                    ? "Sign in with Email"
                    : "Create Local Owner"}
                </span>
              </button>

              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() =>
                  setMode((prev) => (prev === "sign-in" ? "sign-up" : "sign-in"))
                }
              >
                {mode === "sign-in"
                  ? "Need a local account? Create one"
                  : "Already have a local account? Sign in"}
              </button>
            </form>
          </>
        ) : null}

        <p
          className="mono"
          style={{
            margin: "28px 0 0",
            fontSize: 11,
            color: "var(--ink-muted)",
            textAlign: "center",
          }}
        >
          “Well-being is realized by small steps.” — Zeno
        </p>
      </div>
    </main>
  );
}
