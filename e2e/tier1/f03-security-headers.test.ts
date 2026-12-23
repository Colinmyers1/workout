import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-03: Security Headers, CSP & Error Boundaries", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  it("emits hardened Content-Security-Policy on GET /", async () => {
    const res = await ctx.client.get("/");
    expect(res.status).toBe(200);
    const csp = res.header("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-src https://www.youtube-nocookie.com");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
  });

  it("emits hardened Content-Security-Policy on GET /s/[id]", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      bucket: "strength",
      targetDurationMin: 20,
    });
    const { sessionId } = created.json<{ sessionId: string }>();
    const res = await ctx.client.get(`/s/${sessionId}`);
    expect(res.status).toBe(200);
    const csp = res.header("content-security-policy") ?? "";
    expect(csp).toContain("frame-src https://www.youtube-nocookie.com");
    expect(csp).toContain("base-uri 'self'");
  });

  it("sets X-Robots-Tag, X-Frame-Options, and X-Content-Type-Options on routes", async () => {
    const res = await ctx.client.get("/");
    expect(res.header("x-robots-tag")).toBe("noindex, nofollow, noarchive");
    expect(res.header("x-frame-options")).toBe("DENY");
    expect(res.header("x-content-type-options")).toBe("nosniff");
  });

  it("preserves Referrer-Policy: strict-origin-when-cross-origin to prevent YouTube Error 153", async () => {
    const res = await ctx.client.get("/");
    expect(res.header("referrer-policy")).toBe("strict-origin-when-cross-origin");
  });

  it("sets Cache-Control: no-store on /api/dashboard and /sw.js", async () => {
    const apiRes = await ctx.client.get("/api/dashboard");
    expect(apiRes.status).toBe(200);
    expect(apiRes.header("cache-control")).toContain("no-store");
    expect(apiRes.header("pragma")).toBe("no-cache");

    const swRes = await ctx.client.get("/sw.js");
    expect(swRes.status).toBe(200);
    expect(swRes.header("cache-control")).toContain("no-store");
  });
});
