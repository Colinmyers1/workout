import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PHI_CANARY_STRINGS, REPO_ROOT } from "../helpers/constants.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 2 — F-03: Security Headers, CSP & Error Boundaries", () => {
  it("omits unsafe-eval, Google Fonts, and www.youtube.com frame-src in production CSP (W-12)", async () => {
    const ctx = await createIsolatedApp({
      serverOptions: { nodeEnv: "production" },
    });
    try {
      const res = await ctx.client.get("/");
      const csp = res.header("content-security-policy") ?? "";
      expect(csp).not.toContain("'unsafe-eval'");
      expect(csp).not.toContain("fonts.googleapis.com");
      expect(csp).not.toContain("fonts.gstatic.com");
      const frameSrc = csp
        .split(";")
        .find((d) => d.trim().startsWith("frame-src")) ?? "";
      expect(frameSrc).not.toContain("https://www.youtube.com");
      expect(frameSrc).toContain("https://www.youtube-nocookie.com");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("sets Permissions-Policy with usb=() and bluetooth=() and worker-src self", async () => {
    const ctx = await createIsolatedApp();
    try {
      const res = await ctx.client.get("/");
      const perms = res.header("permissions-policy") ?? "";
      expect(perms).toContain("usb=()");
      expect(perms).toContain("bluetooth=()");
      expect(perms).toContain("camera=()");
      expect(res.header("content-security-policy")).toContain("worker-src 'self'");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("disables upgrade-insecure-requests on HTTP loopback and enables it on HTTPS APP_BASE_URL", async () => {
    const httpCtx = await createIsolatedApp();
    try {
      const res = await httpCtx.client.get("/");
      expect(res.header("content-security-policy") ?? "").not.toContain(
        "upgrade-insecure-requests",
      );
    } finally {
      await httpCtx.teardown.cleanupAll();
    }

    // Next.js bakes next.config.ts headers() into routes-manifest.json at build time;
    // verify HTTPS APP_BASE_URL emits upgrade-insecure-requests and Strict-Transport-Security.
    const { execFileSync } = await import("node:child_process");
    const script = [
      'const mod = await import("./apps/web/next.config.ts");',
      "const cfg = mod.default?.headers ? mod.default : mod.default?.default;",
      "const rules = await cfg.headers();",
      'const headers = rules.find((r) => r.source === "/:path*").headers;',
      "console.log(JSON.stringify(Object.fromEntries(headers.map((h) => [h.key.toLowerCase(), h.value]))));",
    ].join("\n");
    const raw = execFileSync(process.execPath, ["--import", "tsx", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "production",
        APP_BASE_URL: "https://node-01.tail1234.ts.net",
      },
    });
    const httpsHeaders = JSON.parse(raw.trim()) as Record<string, string>;
    expect(httpsHeaders["content-security-policy"] ?? "").toContain(
      "upgrade-insecure-requests",
    );
    expect(httpsHeaders["strict-transport-security"] ?? "").toContain("max-age=");
  });

  it("provides sanitized error.tsx, global-error.tsx, and not-found.tsx boundaries (W-16g)", () => {
    for (const file of ["error.tsx", "global-error.tsx", "not-found.tsx"]) {
      const p = path.join(REPO_ROOT, "apps", "web", "src", "app", file);
      expect(fs.existsSync(p), `Expected ${file} to exist`).toBe(true);
      const src = fs.readFileSync(p, "utf8");
      expect(src).not.toContain(".stack");
    }
  });

  it("renders 404 page on invalid session URL with zero stack traces or PHI leakage", async () => {
    const ctx = await createIsolatedApp({
      appStateOverrides: {
        last_overnight_sleep_hours: 4.9,
        last_overnight_hrv: 32,
        athlete_profile_json: JSON.stringify({ injuriesOrNotes: "left knee pain" }),
      },
    });
    try {
      const res = await ctx.client.get("/s/sess-invalid-id-999999");
      expect(res.status).toBe(404);
      expect(res.text).not.toContain("node_modules");
      expect(res.text).not.toContain("at Object.");
      for (const canary of ["left knee pain", "4.9", "Secret Park Loop"]) {
        expect(res.text).not.toContain(canary);
      }
      void PHI_CANARY_STRINGS;
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
