import { describe, expect, it } from "vitest";
import { INTRUDER_EMAIL, OWNER_EMAIL } from "../helpers/constants.js";
import { createIsolatedApp } from "../helpers/fixtures.js";
import { createHttpClient } from "../helpers/http.js";

describe("Tier 1 — F-01: Tailscale Owner Identity Gate", () => {
  it("grants GET /api/dashboard (200) for exact matching Tailscale-User-Login", async () => {
    const ctx = await createIsolatedApp();
    try {
      const res = await ctx.client.get("/api/dashboard");
      expect(res.status).toBe(200);
      const data = res.json<Record<string, unknown>>();
      expect(data.appState).toBeDefined();
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("normalizes uppercase and surrounding whitespace on Tailscale-User-Login", async () => {
    const ctx = await createIsolatedApp();
    try {
      const res = await ctx.client.get("/api/dashboard", {
        ownerEmail: `  ${OWNER_EMAIL.toUpperCase()}  `,
      });
      expect(res.status).toBe(200);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("grants GET / (Control Room RSC) with 200 and no-store headers for owner", async () => {
    const ctx = await createIsolatedApp();
    try {
      const res = await ctx.client.get("/");
      expect(res.status).toBe(200);
      expect(res.text).toContain("PathFit");
      expect(res.header("cache-control")).toContain("no-store");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("grants GET /s/[id] workout player for authenticated owner", async () => {
    const ctx = await createIsolatedApp();
    try {
      const created = await ctx.client.postJson("/api/sessions", {
        skillUsed: "morning-strength",
        bucket: "strength",
        targetDurationMin: 20,
      });
      expect(created.status).toBe(201);
      const { sessionId } = created.json<{ sessionId: string }>();

      const playerRes = await ctx.client.get(`/s/${sessionId}`);
      expect(playerRes.status).toBe(200);
      expect(playerRes.text).toContain("Warm-Up");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("allows strict loopback dev bypass ONLY when non-prod + loopback APP_BASE_URL + loopback Host", async () => {
    // 1. next start forces NODE_ENV=production internally, so dev bypass MUST fail closed (401).
    const ctx = await createIsolatedApp({
      serverOptions: {
        nodeEnv: "development",
        devBypassAuth: "1",
      },
    });
    try {
      const noHeaderClient = createHttpClient(ctx.server.baseUrl, null);
      const res = await noHeaderClient.get("/api/dashboard");
      expect(res.status).toBe(401);
    } finally {
      await ctx.teardown.cleanupAll();
    }

    // 2. Under true NODE_ENV=development + loopback APP_BASE_URL + loopback Host, verifyTailscaleOwner grants dev_bypass
    //    while still rejecting explicit intruder email and non-loopback Host headers.
    const { execFileSync } = await import("node:child_process");
    const { REPO_ROOT } = await import("../helpers/constants.js");
    const script = [
      'import { verifyTailscaleOwner } from "./lib/auth.ts";',
      'const ok = verifyTailscaleOwner(new Headers({ host: "127.0.0.1:3000" }));',
      `const badUser = verifyTailscaleOwner(new Headers({ host: "127.0.0.1:3000", "tailscale-user-login": ${JSON.stringify(INTRUDER_EMAIL)} }));`,
      'const badHost = verifyTailscaleOwner(new Headers({ host: "evil.example.com" }));',
      "console.log(JSON.stringify({ ok, badUser, badHost }));",
    ].join("\n");
    const out = execFileSync(
      process.execPath,
      ["--import", "tsx", "-e", script],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_ENV: "development",
          PATHFIT_DEV_BYPASS_AUTH: "1",
          APP_BASE_URL: "http://127.0.0.1:3000",
          PATHFIT_OWNER_EMAIL: OWNER_EMAIL,
        },
      },
    );
    const parsed = JSON.parse(out.trim()) as {
      ok: { ok: boolean; owner?: { via: string } };
      badUser: { ok: boolean; status?: number };
      badHost: { ok: boolean; status?: number };
    };
    expect(parsed.ok.ok).toBe(true);
    expect(parsed.ok.owner?.via).toBe("dev_bypass");
    expect(parsed.badUser.ok).toBe(false);
    expect([401, 403]).toContain(parsed.badUser.status);
    expect(parsed.badHost.ok).toBe(false);
    expect(parsed.badHost.status).toBe(403);
  });
});
