import { describe, expect, it } from "vitest";
import { addDaysIso, getTodayEt } from "../helpers/date.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 2 — F-16: Coaching Engine Bug Regressions & Boundaries", () => {
  it("NEW-1 regression: maintains load when two DIFFERENT strength exercises log RPE <= 6", async () => {
    const ctx = await createIsolatedApp();
    try {
      const today = getTodayEt();
      const stmt = ctx.db.sqlite.prepare(
        `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES (?, ?, 'strength', ?, ?, ?, ?, 'player')`,
      );
      stmt.run("bm-diff-1", addDaysIso(today, -3), "Push-up", 180, 12, 5);
      stmt.run("bm-diff-2", today, "Goblet Squat", 45, 10, 6);

      const res = await ctx.client.get("/api/dashboard");
      expect(res.status).toBe(200);
      const data = res.json<{ overloadSuggestion: { recommendation: string } }>();
      expect(data.overloadSuggestion.recommendation).toBe("maintain");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("triggers deload_mobility ONLY when HRV drop >= 15% AND RPE >= 9 AND soreness note matches", async () => {
    const ctx = await createIsolatedApp({
      appStateOverrides: {
        last_overnight_hrv: 34,
        baseline_hrv: 40, // -15%
      },
    });
    try {
      const today = getTodayEt();
      ctx.db.sqlite
        .prepare(
          `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES ('bm-hi', ?, 'strength', 'Deadlift', 185, 5, 9, 'player')`,
        )
        .run(today);
      ctx.db.sqlite
        .prepare(
          `INSERT INTO activity_logs (id, local_date, source, category, duration_sec, rpe, trainer_note) VALUES ('log-sore', ?, 'youtube', 'strength', 1500, 9, 'Lower back feels tight and sore')`,
        )
        .run(today);

      const res = await ctx.client.get("/api/dashboard");
      expect(res.status).toBe(200);
      const data = res.json<{ overloadSuggestion: { recommendation: string } }>();
      expect(data.overloadSuggestion.recommendation).toBe("deload_mobility");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("enforces +-45 min Garmin<->YouTube dedup boundary (45m merges vs 46m inserts separately)", async () => {
    const ctx = await createIsolatedApp({ withGarminMock: true });
    try {
      const today = getTodayEt();
      const baseMs = Date.parse(`${today}T12:00:00.000Z`);
      ctx.db.sqlite
        .prepare(
          `INSERT INTO workout_sessions (id, scheduled_date, skill_used, main_video_ids_json, status, completed_at, created_at) VALUES ('sess-11111111-1111-4111-8111-333333333333', ?, 'morning-strength', '["vid-str-1"]', 'completed', ?, ?)`,
        )
        .run(today, baseMs, baseMs);
      ctx.db.sqlite
        .prepare(
          `INSERT INTO activity_logs (id, local_date, started_at, source, category, duration_sec, session_id) VALUES ('log-base', ?, ?, 'youtube', 'strength', 1200, 'sess-11111111-1111-4111-8111-333333333333')`,
        )
        .run(today, baseMs);

      ctx.garminMock!.state.activities = [
        {
          activityId: "gm-45m",
          activityName: "Exactly 45m",
          activityType: { typeKey: "strength_training" },
          startTimeGMT: new Date(baseMs + 45 * 60_000).toISOString(),
          duration: 1200,
        },
        {
          activityId: "gm-46m",
          activityName: "46m apart",
          activityType: { typeKey: "running" },
          startTimeGMT: new Date(baseMs + 46 * 60_000).toISOString(),
          duration: 1200,
        },
      ];

      const sync = await ctx.client.postJson("/api/garmin/sync", { localDate: today });
      expect(sync.status).toBe(200);
      const body = sync.json<{ mergedCount: number; insertedCount: number }>();
      expect(body.mergedCount).toBe(1);
      expect(body.insertedCount).toBe(1);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("handles null baselineHrv safely without NaN or throwing in coaching decisions", async () => {
    const ctx = await createIsolatedApp({
      appStateOverrides: {
        last_overnight_hrv: 40,
        baseline_hrv: null,
        last_overnight_sleep_hours: 7.5,
        ramp_mode_enabled: 0,
      },
    });
    try {
      const res = await ctx.client.get("/api/dashboard");
      expect(res.status).toBe(200);
      expect(res.text).not.toContain("NaN");
      expect(
        res.json<{ recommendation: { downgradedForRecovery: boolean } }>().recommendation
          .downgradedForRecovery,
      ).toBe(false);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("earns streak freeze at 7d (cap 2), consumes on gap=2 days, and resets on gap=3 days", async () => {
    const ctx = await createIsolatedApp();
    try {
      const today = getTodayEt();
      // Streak of 6 with last active yesterday -> manual activity today reaches 7 and earns 1 freeze
      ctx.db.ensureAppState({
        current_streak: 6,
        longest_streak: 6,
        streak_freezes: 0,
        last_active_date: addDaysIso(today, -1),
      });
      const earnRes = await ctx.client.patchJson("/api/state", {
        logManualActivity: { category: "mobility", durationMin: 15, localDate: today },
      });
      expect(earnRes.status).toBe(200);
      expect(ctx.db.getAppState()?.current_streak).toBe(7);
      expect(ctx.db.getAppState()?.streak_freezes).toBe(1);

      // Gap = 2 days (missed 1 day) with 1 freeze -> preserves streak and consumes freeze
      ctx.db.sqlite.exec("DELETE FROM activity_logs;");
      ctx.db.ensureAppState({
        current_streak: 7,
        streak_freezes: 1,
        last_active_date: addDaysIso(today, -2),
      });
      const gap2 = await ctx.client.patchJson("/api/state", {
        logManualActivity: { category: "mobility", durationMin: 15, localDate: today },
      });
      expect(gap2.status).toBe(200);
      expect(ctx.db.getAppState()?.current_streak).toBe(8);
      expect(ctx.db.getAppState()?.streak_freezes).toBe(0);

      // Gap = 3 days (missed 2 days) -> resets streak to 1
      ctx.db.sqlite.exec("DELETE FROM activity_logs;");
      ctx.db.ensureAppState({
        current_streak: 8,
        streak_freezes: 2,
        last_active_date: addDaysIso(today, -3),
      });
      const gap3 = await ctx.client.patchJson("/api/state", {
        logManualActivity: { category: "mobility", durationMin: 15, localDate: today },
      });
      expect(gap3.status).toBe(200);
      expect(ctx.db.getAppState()?.current_streak).toBe(1);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
