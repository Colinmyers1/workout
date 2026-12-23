import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-05: WHO Weekly Rings & Readiness Tiles", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.ensureAppState({
      weekly_intensity_mins: 95,
      weekly_strength_count: 1,
      current_streak: 6,
      longest_streak: 14,
      streak_freezes: 1,
      last_overnight_sleep_hours: 7.4,
      last_overnight_hrv: 52,
      baseline_hrv: 48,
    });
  });

  it("returns weekly intensity minutes and target in dashboard payload", async () => {
    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{
      appState: { weeklyIntensityMins: number; athleteProfile?: { targetWeeklyIntensityMins?: number } };
    }>();
    expect(data.appState.weeklyIntensityMins).toBe(95);
    expect(res.text).toContain("95");
  });

  it("returns weekly strength count in dashboard payload and renders SVG rings", async () => {
    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{ appState: { weeklyStrengthCount: number } }>();
    expect(data.appState.weeklyStrengthCount).toBe(1);

    const htmlRes = await ctx.client.get("/");
    expect(htmlRes.text).toContain("<svg");
  });

  it("returns currentStreak, longestStreak, and streakFreezes accurately", async () => {
    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{
      appState: {
        currentStreak: number;
        longestStreak: number;
        streakFreezes: number;
      };
    }>();
    expect(data.appState.currentStreak).toBe(6);
    expect(data.appState.longestStreak).toBe(14);
    expect(data.appState.streakFreezes).toBe(1);
  });

  it("returns overnight sleep hours and HRV when present", async () => {
    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{
      appState: {
        lastOvernightSleepHours: number | null;
        lastOvernightHrv: number | null;
        baselineHrv: number | null;
      };
    }>();
    expect(data.appState.lastOvernightSleepHours).toBe(7.4);
    expect(data.appState.lastOvernightHrv).toBe(52);
    expect(data.appState.baselineHrv).toBe(48);
  });

  it("renders Baseline pending / dash cleanly when nullable readiness metrics are null", async () => {
    ctx.db.ensureAppState({
      last_overnight_sleep_hours: null,
      last_overnight_hrv: null,
      baseline_hrv: null,
    });
    const htmlRes = await ctx.client.get("/");
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.text).toMatch(/Baseline pending|—/);
  });
});
