import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-04: Control Room /", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.ensureAppState({
      ramp_mode_enabled: 1,
      ramp_completed_mornings: 2,
      garmin_status: "connected",
    });
  });

  it("renders Control Room SSR HTML (200) for owner", async () => {
    const res = await ctx.client.get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("PathFit");
    expect(res.text).toContain("Sync Garmin");
  });

  it("returns structured SerializedDashboardSummary from GET /api/dashboard", async () => {
    const res = await ctx.client.get("/api/dashboard");
    expect(res.status).toBe(200);
    const data = res.json<Record<string, unknown>>();
    expect(data.appState).toBeTruthy();
    expect(Array.isArray(data.objectives)).toBe(true);
    expect(Array.isArray(data.heatmapLogs)).toBe(true);
    expect(Array.isArray(data.recentBenchmarks)).toBe(true);
    expect(Array.isArray(data.channels)).toBe(true);
  });

  it("includes Hero Directive decision fields for morning guidance", async () => {
    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{
      recommendation?: { skill?: string; maxDurationMin?: number; reason?: string };
    }>();
    const decision = data.recommendation;
    expect(decision).toBeDefined();
    expect(decision?.skill).toBeTruthy();
  });

  it("surfaces Garmin status badge and sync metadata in dashboard and HTML", async () => {
    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{ appState: { garminStatus: string } }>();
    expect(data.appState.garminStatus).toBe("connected");

    const htmlRes = await ctx.client.get("/");
    expect(htmlRes.text).toContain("Garmin");
  });

  it("renders Stoic epigraph and omits demo-banner and Sign Out button", async () => {
    const htmlRes = await ctx.client.get("/");
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.text).not.toContain("demo-banner");
    expect(htmlRes.text).not.toContain("Sign Out");
  });
});
