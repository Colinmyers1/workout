import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-09: Manual Activity Logging Modal", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM activity_logs;");
    ctx.db.ensureAppState({
      weekly_intensity_mins: 0,
      weekly_strength_count: 0,
      current_streak: 0,
      longest_streak: 0,
      last_active_date: null,
    });
  });

  it("logs strength activity and increments weeklyStrengthCount", async () => {
    const res = await ctx.client.patchJson("/api/state", {
      logManualActivity: {
        category: "strength",
        durationMin: 25,
        rpe: 7,
      },
    });
    expect(res.status).toBe(200);
    const data = res.json<{
      appState: { weeklyStrengthCount: number; weeklyIntensityMins: number };
      heatmapLogs: Array<{ category: string; durationSec: number }>;
    }>();
    expect(data.appState.weeklyStrengthCount).toBe(1);
    expect(data.heatmapLogs.some((l) => l.category === "strength" && l.durationSec >= 25 * 60)).toBe(
      true,
    );
  });

  it("logs cardio activity and adds active minutes to heatmapLogs", async () => {
    const res = await ctx.client.patchJson("/api/state", {
      logManualActivity: {
        category: "cardio",
        durationMin: 30,
        rpe: 6,
      },
    });
    expect(res.status).toBe(200);
    const data = res.json<{
      heatmapLogs: Array<{ category: string; durationSec: number }>;
    }>();
    const cardioSecs = data.heatmapLogs
      .filter((l) => l.category === "cardio")
      .reduce((sum, l) => sum + l.durationSec, 0);
    expect(cardioSecs).toBe(30 * 60);
  });

  it("logs mobility >= 15 minutes and qualifies streak", async () => {
    const today = getTodayEt();
    const res = await ctx.client.patchJson("/api/state", {
      logManualActivity: {
        category: "mobility",
        durationMin: 15,
        localDate: today,
      },
    });
    expect(res.status).toBe(200);
    const data = res.json<{ appState: { currentStreak: number; lastActiveDate: string | null } }>();
    expect(data.appState.currentStreak).toBe(1);
    expect(data.appState.lastActiveDate).toBe(today);
  });

  it("persists trainerNote on manual activity_logs row", async () => {
    const res = await ctx.client.patchJson("/api/state", {
      logManualActivity: {
        category: "other",
        durationMin: 20,
        trainerNote: "Ruck around neighborhood with 20 lb vest",
      },
    });
    expect(res.status).toBe(200);
    const logs = ctx.db.getActivityLogs();
    expect(logs.length).toBe(1);
    expect(logs[0].source).toBe("manual");
    expect(logs[0].trainer_note).toBe("Ruck around neighborhood with 20 lb vest");
  });

  it("persists RPE on manual activity_logs row", async () => {
    const res = await ctx.client.patchJson("/api/state", {
      logManualActivity: {
        category: "strength",
        durationMin: 30,
        rpe: 8,
      },
    });
    expect(res.status).toBe(200);
    const logs = ctx.db.getActivityLogs();
    expect(logs[0].rpe).toBe(8);
  });
});
