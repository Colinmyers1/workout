"use client";

import Link from "next/link";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  void error;

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100dvh",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "32px 20px",
          backgroundColor: "#F6F4EF",
          color: "#171A17",
          fontFamily:
            "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
          boxSizing: "border-box",
        }}
      >
        <main
          style={{
            width: "100%",
            maxWidth: "480px",
            backgroundColor: "#FFFFFF",
            border: "1px solid #E2DDD3",
            borderRadius: "18px",
            padding: "36px 32px",
            boxShadow: "0 1px 2px rgba(23, 26, 23, 0.04)",
            boxSizing: "border-box",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "baseline",
              justifyContent: "space-between",
              paddingBottom: "18px",
              borderBottom: "1px solid #E2DDD3",
              marginBottom: "24px",
            }}
          >
            <span
              style={{
                fontFamily: "Georgia, 'Times New Roman', serif",
                fontSize: "32px",
                lineHeight: 1,
                color: "#171A17",
              }}
            >
              Path<em style={{ color: "#284B3B", fontStyle: "italic" }}>Fit</em>
            </span>
            <span
              style={{
                fontFamily: "ui-monospace, SFMono-Regular, monospace",
                fontSize: "11px",
                padding: "4px 10px",
                borderRadius: "999px",
                backgroundColor: "#F5E8E6",
                color: "#9E3E32",
                border: "1px solid rgba(158, 62, 50, 0.28)",
              }}
            >
              Recovery
            </span>
          </div>

          <h1
            style={{
              margin: "0 0 10px",
              fontFamily: "Georgia, 'Times New Roman', serif",
              fontSize: "30px",
              fontWeight: 400,
              lineHeight: 1.15,
            }}
          >
            The room needs a steady reload
          </h1>
          <p
            style={{
              margin: "0 0 24px",
              fontSize: "14px",
              lineHeight: 1.6,
              color: "#575B55",
            }}
          >
            An unexpected interruption occurred before this page could finish
            rendering. No details were exposed.
          </p>

          <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => reset()}
              style={{
                height: "40px",
                padding: "0 18px",
                borderRadius: "999px",
                border: "1px solid #284B3B",
                backgroundColor: "#284B3B",
                color: "#F6F4EF",
                fontSize: "14px",
                fontWeight: 500,
                cursor: "pointer",
              }}
            >
              Try Again
            </button>
            <Link
              href="/"
              style={{
                display: "inline-flex",
                alignItems: "center",
                height: "40px",
                padding: "0 18px",
                borderRadius: "999px",
                border: "1px solid #CFC8BA",
                backgroundColor: "#FFFFFF",
                color: "#171A17",
                fontSize: "14px",
                fontWeight: 500,
                textDecoration: "none",
                boxSizing: "border-box",
              }}
            >
              Return to Control Room
            </Link>
          </div>
        </main>
      </body>
    </html>
  );
}
