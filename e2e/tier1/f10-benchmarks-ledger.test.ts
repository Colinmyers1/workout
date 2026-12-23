import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addDaysIso, getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-10: Benchmarks & 14-Day Trainer Notes Ledger", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM benchmarks; DELETE FROM activity_logs; DELETE FROM workout_sessions;");
  });

  it("returns recentBenchmarks in GET /api/dashboard", async () => {
    const today = getTodayEt();
    ctx.db.sqlite
      .prepare(
        `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("bm-1", today, "strength", "Goblet Squat", 50, 10, 6, "player");

    const res = await ctx.client.get("/api/dashboard");
    expect(res.status).toBe(200);
    const data = res.json<{ recentBenchmarks: Array<{ exerciseName: string; metricValue: number }> }>();
    expect(data.recentBenchmarks.length).toBe(1);
    expect(data.recentBenchmarks[0].exerciseName).toBe("Goblet Squat");
    expect(data.recentBenchmarks[0].metricValue).toBe(50);
  });

  it("returns recentLogs containing trainer notes in GET /api/dashboard", async () => {
    const today = getTodayEt();
    ctx.db.sqlite
      .prepare(
        `INSERT INTO activity_logs (id, local_date, source, category, duration_sec, trainer_note) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("log-note-1", today, "manual", "mobility", 900, "Thoracic mobility felt smooth");

    const res = await ctx.client.get("/api/dashboard");
    const data = res.json<{ recentLogs: Array<{ trainerNote: string | null }> }>();
    expect(data.recentLogs.some((l) => l.trainerNote === "Thoracic mobility felt smooth")).toBe(
      true,
    );
  });

  it("surfaces post-workout debrief note in the 14-day ledger", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      bucket: "strength",
      targetDurationMin: 20,
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const debrief = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, {
      rpe: 6,
      trainerNote: "Shoulders crisp on overhead press",
    });
    expect(debrief.status).toBe(200);

    const dash = await ctx.client.get("/api/dashboard");
    const data = dash.json<{ recentLogs: Array<{ trainerNote: string | null }> }>();
    expect(data.recentLogs.some((l) => l.trainerNote === "Shoulders crisp on overhead press")).toBe(
      true,
    );
  });

  it("surfaces manual activity note in Control Room HTML ledger", async () => {
    await ctx.client.patchJson("/api/state", {
      logManualActivity: {
        category: "strength",
        durationMin: 25,
        trainerNote: "Kettlebell swings felt explosive",
      },
    });

    const html = await ctx.client.get("/");
    expect(html.status).toBe(200);
    expect(html.text).toContain("Kettlebell swings felt explosive");
  });

  it("includes overloadSuggestion state in dashboard when progressive overload applies", async () => {
    const today = getTodayEt();
    const stmt = ctx.db.sqlite.prepare(
      `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    stmt.run("bm-ov-1", addDaysIso(today, -3), "strength", "Goblet Squat", 45, 10, 6, "player");
    stmt.run("bm-ov-2", today, "strength", "Goblet Squat", 45, 10, 5, "player");

    const dash = await ctx.client.get("/api/dashboard");
    const data = dash.json<{ overloadSuggestion: { recommendation: string } }>();
    expect(data.overloadSuggestion.recommendation).toBe("progress");
  });
});
