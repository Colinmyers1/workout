import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-15: Post-Workout Debrief", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec(
      "DELETE FROM benchmarks; DELETE FROM activity_logs; DELETE FROM workout_sessions;",
    );
    ctx.db.sqlite.exec("UPDATE videos SET last_played_at = NULL;");
    ctx.db.ensureAppState({
      ramp_mode_enabled: 1,
      ramp_completed_mornings: 0,
      current_streak: 0,
      weekly_intensity_mins: 0,
      weekly_strength_count: 0,
      last_active_date: null,
    });
  });

  it("completes session via basic debrief (RPE only)", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const res = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, { rpe: 6 });
    expect(res.status).toBe(200);
    const data = res.json<{
      alreadyCompleted: boolean;
      session: { status: string };
      activityLog: { source: string; rpe: number };
    }>();
    expect(data.alreadyCompleted).toBe(false);
    expect(data.session.status).toBe("completed");
    expect(data.activityLog.source).toBe("youtube");
    expect(data.activityLog.rpe).toBe(6);
  });

  it("inserts a player benchmark when exerciseName, weight, and reps are provided", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const res = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, {
      rpe: 6,
      exerciseName: "Goblet Squat",
      weight: 50,
      reps: 10,
      category: "strength",
    });
    expect(res.status).toBe(200);
    const benchmarks = ctx.db.getBenchmarks();
    expect(benchmarks.length).toBe(1);
    expect(benchmarks[0].exercise_name).toBe("Goblet Squat");
    expect(benchmarks[0].metric_value).toBe(50);
    expect(benchmarks[0].source).toBe("player");
  });

  it("persists tightness trainerNote on debrief activity log", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "mobility-recovery",
      mainVideoIds: ["vid-mob-2"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const res = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, {
      rpe: 4,
      trainerNote: "Hamstrings slightly tight at start, loosened up by minute 12",
    });
    expect(res.status).toBe(200);
    const logs = ctx.db.getActivityLogs();
    expect(logs[0].trainer_note).toBe(
      "Hamstrings slightly tight at start, loosened up by minute 12",
    );
  });

  it("stamps videos.last_played_at for all videos in the debriefed session", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      warmupVideoId: "vid-warmup-1",
      mainVideoIds: ["vid-str-1"],
      cooldownVideoId: "vid-cooldown-1",
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, { rpe: 7 });
    const videos = ctx.db.getVideos();
    const playedIds = videos.filter((v) => v.last_played_at !== null).map((v) => v.id);
    expect(playedIds).toContain("vid-warmup-1");
    expect(playedIds).toContain("vid-str-1");
    expect(playedIds).toContain("vid-cooldown-1");
  });

  it("returns explicit allowlisted appState in debrief response without internal fields", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const res = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, { rpe: 6 });
    const data = res.json<{ appState: Record<string, unknown> }>();
    expect(data.appState).toBeDefined();
    expect(data.appState.isDemo).toBeUndefined();
    expect(data.appState.vo2Max).toBeUndefined();
    expect(typeof data.appState.currentStreak).toBe("number");
  });
});
