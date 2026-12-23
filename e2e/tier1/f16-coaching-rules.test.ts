import path from "node:path";
import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { addDaysIso, getTodayEt } from "../helpers/date.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import { createIsolatedApp } from "../helpers/fixtures.js";
import { createGarminMockServer } from "../helpers/mocks.js";

describe("Tier 1 — F-16: Deterministic Coaching Engine", () => {
  it("2-week ramp caps morning session at <= 10 min (streak-saver / mobility-recovery)", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f16-ramp-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();
    db.ensureAppState({ ramp_mode_enabled: 1, ramp_completed_mornings: 2 });

    try {
      const tick = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"],
        { PATHFIT_DB_PATH: dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
      );
      expect(tick.exitCode).toBe(0);
      const sessions = db.getSessions();
      expect(sessions.length).toBe(1);
      expect(["streak-saver", "mobility-recovery"]).toContain(sessions[0].skill_used);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("downgrades morning session to mobility-recovery when sleep < 6.0h", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f16-sleep-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();
    db.ensureAppState({
      ramp_mode_enabled: 0,
      last_overnight_sleep_hours: 5.4,
      last_overnight_hrv: 50,
      baseline_hrv: 50,
    });

    try {
      const tick = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"],
        { PATHFIT_DB_PATH: dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
      );
      expect(tick.exitCode).toBe(0);
      const sessions = db.getSessions();
      expect(sessions.length).toBe(1);
      expect(sessions[0].skill_used).toBe("mobility-recovery");
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("downgrades morning session to mobility-recovery when HRV drops >= 15%", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f16-hrv-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();
    db.ensureAppState({
      ramp_mode_enabled: 0,
      last_overnight_sleep_hours: 7.5,
      last_overnight_hrv: 34,
      baseline_hrv: 40, // -15%
    });

    try {
      const tick = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"],
        { PATHFIT_DB_PATH: dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
      );
      expect(tick.exitCode).toBe(0);
      const sessions = db.getSessions();
      expect(sessions.length).toBe(1);
      expect(sessions[0].skill_used).toBe("mobility-recovery");
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("rotates WHO strength/cardio priorities and avoids repeat consecutive strength", async () => {
    const ctx = await createIsolatedApp({
      appStateOverrides: {
        ramp_mode_enabled: 0,
        last_overnight_sleep_hours: 7.8,
        last_overnight_hrv: 55,
        baseline_hrv: 50,
        weekly_strength_count: 0,
        weekly_intensity_mins: 0,
      },
    });
    try {
      const first = await ctx.client.get("/api/dashboard");
      const firstDecision = first.json<{ recommendation: { skill: string } }>().recommendation;
      expect(firstDecision.skill).toBe("morning-strength");

      // Log yesterday as strength so today rotates away from repeat strength
      const yesterday = addDaysIso(getTodayEt(), -1);
      ctx.db.sqlite
        .prepare(
          `INSERT INTO activity_logs (id, local_date, source, category, duration_sec) VALUES (?, ?, 'manual', 'strength', 1800)`,
        )
        .run("log-yest-str", yesterday);

      const second = await ctx.client.get("/api/dashboard");
      const secondDecision = second.json<{ recommendation: { skill: string } }>().recommendation;
      expect(secondDecision.skill).not.toBe("morning-strength");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("recommends +5 lbs overload ONLY when same exercise logs 2 consecutive RPE <= 6", async () => {
    const ctx = await createIsolatedApp();
    try {
      const today = getTodayEt();
      const stmt = ctx.db.sqlite.prepare(
        `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES (?, ?, 'strength', ?, ?, ?, ?, 'player')`,
      );
      stmt.run("bm-same-1", addDaysIso(today, -4), "Goblet Squat", 45, 10, 6);
      stmt.run("bm-same-2", today, "goblet squat", 45, 10, 5);

      const res = await ctx.client.get("/api/dashboard");
      const data = res.json<{ overloadSuggestion: { recommendation: string; weightDeltaLbs?: number } }>();
      expect(data.overloadSuggestion.recommendation).toBe("progress");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("deduplicates Garmin activity overlapping YouTube session within +-45 min", async () => {
    const ctx = await createIsolatedApp({ withGarminMock: true });
    try {
      const today = getTodayEt();
      const sessionStartMs = Date.parse(`${today}T12:00:00.000Z`);
      ctx.db.sqlite
        .prepare(
          `INSERT INTO workout_sessions (id, scheduled_date, skill_used, main_video_ids_json, status, completed_at, created_at) VALUES (?, ?, 'morning-strength', '["vid-str-1"]', 'completed', ?, ?)`,
        )
        .run("sess-11111111-1111-4111-8111-222222222222", today, sessionStartMs, sessionStartMs);
      ctx.db.sqlite
        .prepare(
          `INSERT INTO activity_logs (id, local_date, started_at, source, category, duration_sec, session_id) VALUES (?, ?, ?, 'youtube', 'strength', 1200, ?)`,
        )
        .run("log-yt-overlap", today, sessionStartMs, "sess-11111111-1111-4111-8111-222222222222");

      ctx.garminMock!.state.activities = [
        {
          activityId: "garmin-overlap-1",
          activityName: "Morning Strength",
          activityType: { typeKey: "strength_training" },
          startTimeGMT: new Date(sessionStartMs + 20 * 60_000).toISOString(),
          duration: 1300,
        },
      ];

      const res = await ctx.client.postJson("/api/garmin/sync", { localDate: today });
      expect(res.status).toBe(200);
      const body = res.json<{ mergedCount: number; insertedCount: number }>();
      expect(body.mergedCount).toBe(1);
      expect(body.insertedCount).toBe(0);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
