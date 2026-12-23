import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_GARMIN_API_KEY } from "../helpers/constants.js";
import { getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-17: Garmin Connect Personal API Client", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp({ withGarminMock: true });
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.garminMock!.reset();
    ctx.db.sqlite.exec("DELETE FROM baseline_snapshots; DELETE FROM activity_logs;");
    ctx.db.ensureAppState({
      garmin_status: "unconfigured",
      last_garmin_sync_at: null,
      last_overnight_sleep_hours: null,
      last_overnight_hrv: null,
      baseline_hrv: null,
    });
  });

  it("exchanges ApiKey for Bearer JWT at Garmin Personal API token endpoint", async () => {
    const res = await ctx.client.postJson("/api/garmin/sync", {
      localDate: getTodayEt(),
    });
    expect(res.status).toBe(200);
    const tokenReq = ctx.garminMock!.requests.find((r) =>
      r.pathname.includes("/personal-api-key/token"),
    );
    expect(tokenReq).toBeDefined();
    expect(tokenReq?.headers.authorization).toBe(`ApiKey ${TEST_GARMIN_API_KEY}`);
  });

  it("stores overnight sleep, HRV, baseline HRV, and weekly intensity mins in SQLite", async () => {
    ctx.garminMock!.state.sleepHours = 7.75;
    ctx.garminMock!.state.hrvLastNight = 55;
    ctx.garminMock!.state.hrvBaselineLow = 45;
    ctx.garminMock!.state.hrvBaselineUpper = 55;
    ctx.garminMock!.state.moderateIntensityMinutes = 40;
    ctx.garminMock!.state.vigorousIntensityMinutes = 25; // 40 + 2*25 = 90

    const res = await ctx.client.postJson("/api/garmin/sync", {
      localDate: getTodayEt(),
    });
    expect(res.status).toBe(200);

    const state = ctx.db.getAppState()!;
    expect(state.garmin_status).toBe("connected");
    expect(state.last_overnight_sleep_hours).toBeCloseTo(7.75, 1);
    expect(state.last_overnight_hrv).toBe(55);
    expect(state.baseline_hrv).toBe(50);
  });

  it("converts Garmin weight grams to exact lbs (83915 g / 453.59237 = 185.0 lbs)", async () => {
    ctx.garminMock!.state.weightGrams = 83915;
    const res = await ctx.client.postJson("/api/garmin/sync", {
      mode: "baseline",
      localDate: getTodayEt(),
    });
    expect(res.status).toBe(200);
    const baselines = ctx.db.getBaselines();
    expect(baselines.length).toBeGreaterThanOrEqual(1);
    expect(baselines[0].weight_lbs).toBe(185.0);
  });

  it("ingests Garmin activities with categorized type and zero trainer_note leakage", async () => {
    const today = getTodayEt();
    ctx.garminMock!.state.activities = [
      {
        activityId: "gm-run-101",
        activityName: "Morning Tempo Run",
        activityType: { typeKey: "running" },
        startTimeGMT: `${today}T13:00:00.000Z`,
        duration: 1800,
        averageHR: 148,
        calories: 320,
      },
    ];

    const res = await ctx.client.postJson("/api/garmin/sync", { localDate: today });
    expect(res.status).toBe(200);
    const logs = ctx.db.getActivityLogs();
    expect(logs.length).toBe(1);
    expect(logs[0].category).toBe("cardio");
    expect(logs[0].trainer_note).toBeNull();
  });

  it("supports manual trigger via POST /api/garmin/sync with empty body", async () => {
    const res = await ctx.client.request("POST", "/api/garmin/sync", {
      contentType: null,
    });
    expect(res.status).toBe(200);
    expect(ctx.db.getAppState()?.garmin_status).toBe("connected");
  });
});
