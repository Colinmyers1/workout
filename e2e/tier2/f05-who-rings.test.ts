import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-05: WHO Weekly Rings & Readiness Boundaries", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM baseline_snapshots;");
    ctx.db.ensureAppState({
      ramp_mode_enabled: 0,
      last_overnight_sleep_hours: null,
      last_overnight_hrv: null,
      baseline_hrv: null,
      streak_freezes: 0,
    });
  });

  it("never leaks vo2Max, restingHr, or weightLbs inside dashboard appState or readiness HTML", async () => {
    ctx.db.sqlite
      .prepare(
        `INSERT INTO baseline_snapshots (id, captured_at, weight_lbs, vo2_max, resting_hr) VALUES ('b1', ?, 185.0, 48.2, 52)`,
      )
      .run(getTodayEt());

    const api = await ctx.client.get("/api/dashboard");
    const data = api.json<{ appState: Record<string, unknown> }>();
    expect(data.appState.vo2Max).toBeUndefined();
    expect(data.appState.restingHr).toBeUndefined();
    expect(data.appState.weightLbs).toBeUndefined();

    const html = await ctx.client.get("/");
    expect(html.text).not.toContain("vo2Max");
    expect(html.text).not.toContain("restingHr");
  });

  it("applies exact sleep < 6.0h boundary (5.9h downgrades vs 6.0h does not)", async () => {
    ctx.db.ensureAppState({
      last_overnight_sleep_hours: 5.9,
      last_overnight_hrv: 50,
      baseline_hrv: 50,
    });
    const lowRes = await ctx.client.get("/api/dashboard");
    const lowDecision = lowRes.json<{ recommendation: { downgradedForRecovery: boolean } }>()
      .recommendation;
    expect(lowDecision.downgradedForRecovery).toBe(true);

    ctx.db.ensureAppState({ last_overnight_sleep_hours: 6.0 });
    const okRes = await ctx.client.get("/api/dashboard");
    const okDecision = okRes.json<{ recommendation: { downgradedForRecovery: boolean } }>()
      .recommendation;
    expect(okDecision.downgradedForRecovery).toBe(false);
  });

  it("applies exact HRV -15% boundary (-15% downgrades vs -14% does not)", async () => {
    ctx.db.ensureAppState({
      last_overnight_sleep_hours: 7.5,
      baseline_hrv: 100,
      last_overnight_hrv: 85, // -15%
    });
    const lowRes = await ctx.client.get("/api/dashboard");
    expect(
      lowRes.json<{ recommendation: { downgradedForRecovery: boolean } }>().recommendation
        .downgradedForRecovery,
    ).toBe(true);

    ctx.db.ensureAppState({ last_overnight_hrv: 86 }); // -14%
    const okRes = await ctx.client.get("/api/dashboard");
    expect(
      okRes.json<{ recommendation: { downgradedForRecovery: boolean } }>().recommendation
        .downgradedForRecovery,
    ).toBe(false);
  });

  it("enforces SQLite CHECK constraint capping streak_freezes to 0..2", () => {
    expect(() =>
      ctx.db.sqlite.prepare("UPDATE app_state SET streak_freezes = 3 WHERE id = 1").run(),
    ).toThrow();
    expect(() =>
      ctx.db.sqlite.prepare("UPDATE app_state SET streak_freezes = -1 WHERE id = 1").run(),
    ).toThrow();
  });

  it("handles null baselineHrv without NaN or Infinity in dashboard JSON/HTML", async () => {
    ctx.db.ensureAppState({ last_overnight_hrv: 44, baseline_hrv: null });
    const api = await ctx.client.get("/api/dashboard");
    expect(api.status).toBe(200);
    expect(api.text).not.toContain("NaN");
    expect(api.text).not.toContain("Infinity");

    const html = await ctx.client.get("/");
    expect(html.status).toBe(200);
    expect(html.text).not.toContain("NaN%");
  });
});
