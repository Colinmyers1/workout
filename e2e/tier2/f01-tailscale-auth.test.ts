import { describe, expect, it } from "vitest";
import { INTRUDER_EMAIL } from "../helpers/constants.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 2 — F-01: Tailscale Owner Identity Gate Boundaries & Security", () => {
  it("rejects missing or empty Tailscale-User-Login with 401 and never redirects to /sign-in", async () => {
    const ctx = await createIsolatedApp();
    try {
      const missingApi = await ctx.client.get("/api/dashboard", { ownerEmail: null });
      expect(missingApi.status).toBe(401);

      const emptyPage = await ctx.client.get("/", { ownerEmail: "   " });
      expect(emptyPage.status).toBe(401);
      expect(emptyPage.header("location") ?? "").not.toContain("/sign-in");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("rejects mismatched Tailscale-User-Login with 403", async () => {
    const ctx = await createIsolatedApp();
    try {
      const res = await ctx.client.get("/api/dashboard", {
        ownerEmail: INTRUDER_EMAIL,
      });
      expect(res.status).toBe(403);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("fails closed (401) when PATHFIT_OWNER_EMAIL is unset", async () => {
    const ctx = await createIsolatedApp({
      serverOptions: { ownerEmail: null },
    });
    try {
      const res = await ctx.client.get("/api/dashboard", {
        ownerEmail: "anyone@example.com",
      });
      expect(res.status).toBe(401);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("rejects DNS-rebinding Host header (evil.example.com) with 403", async () => {
    const ctx = await createIsolatedApp();
    try {
      const res = await ctx.client.get("/api/dashboard", {
        host: "evil.example.com:3000",
      });
      expect(res.status).toBe(403);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("disables PATHFIT_DEV_BYPASS_AUTH=1 when NODE_ENV=production or APP_BASE_URL is non-loopback (W-4)", async () => {
    const prodCtx = await createIsolatedApp({
      serverOptions: { nodeEnv: "production", devBypassAuth: "1" },
    });
    try {
      const res = await prodCtx.client.get("/api/dashboard", { ownerEmail: null });
      expect(res.status).toBe(401);
    } finally {
      await prodCtx.teardown.cleanupAll();
    }

    const remoteUrlCtx = await createIsolatedApp({
      serverOptions: {
        nodeEnv: "development",
        devBypassAuth: "1",
        appBaseUrl: "https://node-01.tail1234.ts.net",
      },
    });
    try {
      const res = await remoteUrlCtx.client.get("/api/dashboard", { ownerEmail: null });
      expect(res.status).toBe(401);
    } finally {
      await remoteUrlCtx.teardown.cleanupAll();
    }
  });

  it("ignores spoofed X-Forwarded-* headers and rejects comma-joined Tailscale-User-Login", async () => {
    const ctx = await createIsolatedApp();
    try {
      const spoofed = await ctx.client.get("/api/dashboard", {
        ownerEmail: null,
        headers: {
          "X-Forwarded-User": "owner@example.com",
          "X-Forwarded-Host": "127.0.0.1",
          "X-Forwarded-For": "127.0.0.1",
        },
      });
      expect(spoofed.status).toBe(401);

      const multiHeader = await ctx.client.get("/api/dashboard", {
        ownerEmail: "owner@example.com, intruder@example.com",
      });
      expect(multiHeader.status).toBe(403);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
