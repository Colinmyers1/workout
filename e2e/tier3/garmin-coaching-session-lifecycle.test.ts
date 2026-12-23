import { describe, expect, it } from "vitest";
import { addDaysIso, getTodayEt } from "../helpers/date.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 3 — Garmin, Coaching, Session & Debrief Cross-Feature Flows", () => {
  it("Pair 1: Garmin sync -> coaching recommendation -> session creation -> debrief -> heatmap & OKR dashboard", async () => {
    const ctx = await createIsolatedApp({
      withGarminMock: true,
      appStateOverrides: {
        ramp_mode_enabled: 0,
        ramp_completed_mornings: 7,
      },
    });
    try {
      const today = getTodayEt();
      ctx.db.sqlite
        .prepare(
          `INSERT INTO objectives (id, title, start_date, target_date, status) VALUES ('obj-p1', 'Strength & Aerobic Base', ?, ?, 'active')`,
        )
        .run(addDaysIso(today, -14), addDaysIso(today, 70));
      ctx.db.sqlite
        .prepare(
          `INSERT INTO key_results (id, objective_id, metric_type, label, baseline_value, current_value, target_value, unit, source) VALUES ('kr-p1', 'obj-p1', 'who_minutes', 'Weekly WHO mins', 0, 80, 150, 'mins', 'garmin')`,
        )
        .run();

      ctx.garminMock!.state.sleepHours = 7.8;
      ctx.garminMock!.state.hrvLastNight = 55;
      ctx.garminMock!.state.hrvBaselineLow = 45;
      ctx.garminMock!.state.hrvBaselineUpper = 55;
      ctx.garminMock!.state.moderateIntensityMinutes = 40;
      ctx.garminMock!.state.vigorousIntensityMinutes = 20; // 40 + 40 = 80

      const sync = await ctx.client.postJson("/api/garmin/sync", { localDate: today });
      expect(sync.status).toBe(200);

      const dash1 = await ctx.client.get("/api/dashboard");
      expect(dash1.status).toBe(200);
      const d1 = dash1.json<{
        recommendation: { skill: string; bucket: string; downgradedForRecovery: boolean };
        appState: { weeklyIntensityMins: number };
      }>();
      expect(d1.recommendation.downgradedForRecovery).toBe(false);
      expect(d1.recommendation.skill).toBe("morning-strength");
      expect(d1.appState.weeklyIntensityMins).toBe(80);

      const created = await ctx.client.postJson("/api/sessions", {
        skillUsed: d1.recommendation.skill,
        bucket: d1.recommendation.bucket,
        scheduledDate: today,
        targetDurationMin: 25,
      });
      expect(created.status).toBe(201);
      const { sessionId } = created.json<{ sessionId: string }>();

      const debrief = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, {
        rpe: 6,
        exerciseName: "Goblet Squat",
        weight: 45,
        reps: 10,
        category: "strength",
        trainerNote: "Clean depth and steady tempo",
      });
      expect(debrief.status).toBe(200);

      const dash2 = await ctx.client.get("/api/dashboard");
      expect(dash2.status).toBe(200);
      const d2 = dash2.json<{
        appState: { currentStreak: number; weeklyStrengthCount: number };
        heatmapLogs: Array<{ localDate: string; sessionId: string | null }>;
        recentBenchmarks: Array<{ exerciseName: string; metricValue: number }>;
        objectives: Array<{
          objective: { id: string };
          pacing: { percentComplete: number; status: string };
        }>;
      }>();
      expect(d2.appState.currentStreak).toBe(1);
      expect(d2.appState.weeklyStrengthCount).toBe(1);
      expect(d2.heatmapLogs.some((l) => l.localDate === today && l.sessionId === sessionId)).toBe(
        true,
      );
      expect(
        d2.recentBenchmarks.some((b) => b.exerciseName === "Goblet Squat" && b.metricValue === 45),
      ).toBe(true);
      expect(d2.objectives[0].pacing.percentComplete).toBeGreaterThan(0);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 2: Ramp active + low sleep downgrade (<6.0h) caps recovery session at 10m and debrief advances ramp", async () => {
    const ctx = await createIsolatedApp({
      withGarminMock: true,
      appStateOverrides: {
        ramp_mode_enabled: 1,
        ramp_completed_mornings: 2,
      },
    });
    try {
      const today = getTodayEt();
      ctx.garminMock!.state.sleepHours = 5.3;
      ctx.garminMock!.state.hrvLastNight = 50;
      ctx.garminMock!.state.hrvBaselineLow = 45;
      ctx.garminMock!.state.hrvBaselineUpper = 55;

      const sync = await ctx.client.postJson("/api/garmin/sync", { localDate: today });
      expect(sync.status).toBe(200);

      const dash = await ctx.client.get("/api/dashboard");
      const summary = dash.json<{
        recommendation: {
          skill: string;
          bucket: string;
          downgradedForRecovery: boolean;
          maxDurationMin: number;
        };
      }>();
      expect(summary.recommendation.downgradedForRecovery).toBe(true);
      expect(summary.recommendation.skill).toBe("mobility-recovery");
      expect(summary.recommendation.maxDurationMin).toBe(10);

      const created = await ctx.client.postJson("/api/sessions", {
        skillUsed: summary.recommendation.skill,
        bucket: summary.recommendation.bucket,
        scheduledDate: today,
        targetDurationMin: summary.recommendation.maxDurationMin,
      });
      expect(created.status).toBe(201);
      const { sessionId, session } = created.json<{
        sessionId: string;
        session: { warmupVideo: unknown; cooldownVideo: unknown; totalDurationSec: number };
      }>();
      expect(session.warmupVideo).toBeNull();
      expect(session.cooldownVideo).toBeNull();
      expect(session.totalDurationSec).toBeLessThanOrEqual(720);

      const debrief = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, {
        rpe: 4,
      });
      expect(debrief.status).toBe(200);
      expect(debrief.json<{ appState: { rampCompletedMornings: number } }>().appState.rampCompletedMornings).toBe(
        3,
      );
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 9: Garmin act.name soreness bait NEVER leaks to trainer_note and does NOT trigger deload", async () => {
    const ctx = await createIsolatedApp({
      withGarminMock: true,
      appStateOverrides: {
        baseline_hrv: 50,
      },
    });
    try {
      const today = getTodayEt();
      ctx.db.sqlite
        .prepare(
          `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES ('bm-bait', ?, 'strength', 'Deadlift', 185, 5, 9, 'player')`,
        )
        .run(today);

      // Low HRV (-20%) + high RPE 9 + untrusted Garmin act.name containing soreness words
      ctx.garminMock!.state.hrvLastNight = 40;
      ctx.garminMock!.state.hrvBaselineLow = 45;
      ctx.garminMock!.state.hrvBaselineUpper = 55; // avg 50 -> -20%
      ctx.garminMock!.state.activities = [
        {
          activityId: "gm-sore-bait",
          activityName: "Sore Legs Exhausted Knee Pain Secret Park Loop",
          activityType: { typeKey: "walking" },
          startTimeGMT: `${today}T14:00:00.000Z`,
          duration: 1200,
        },
      ];

      const sync = await ctx.client.postJson("/api/garmin/sync", { localDate: today });
      expect(sync.status).toBe(200);

      const logs = ctx.db.getActivityLogs();
      expect(logs.length).toBe(1);
      expect(logs[0].trainer_note).toBeNull();

      const dash = await ctx.client.get("/api/dashboard");
      expect(dash.status).toBe(200);
      expect(dash.text).not.toContain("Secret Park Loop");
      const data = dash.json<{
        overloadSuggestion: { recommendation: string };
      }>();
      expect(data.overloadSuggestion.recommendation).not.toBe("deload_mobility");
      expect(data.overloadSuggestion.recommendation).toBe("maintain");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 24: Debrief tightness note + RPE >= 9 + low HRV (>=15% drop) triggers deload_mobility recommendation", async () => {
    const ctx = await createIsolatedApp({
      withGarminMock: true,
      appStateOverrides: {
        baseline_hrv: 50,
      },
    });
    try {
      const today = getTodayEt();
      ctx.garminMock!.state.hrvLastNight = 40;
      ctx.garminMock!.state.hrvBaselineLow = 45;
      ctx.garminMock!.state.hrvBaselineUpper = 55; // avg 50 -> -20%
      await ctx.client.postJson("/api/garmin/sync", { localDate: today });

      const created = await ctx.client.postJson("/api/sessions", {
        skillUsed: "morning-strength",
        scheduledDate: today,
        mainVideoIds: ["vid-str-2"],
      });
      const { sessionId } = created.json<{ sessionId: string }>();

      const debrief = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, {
        rpe: 9,
        exerciseName: "Barbell Row",
        weight: 135,
        reps: 8,
        category: "strength",
        trainerNote: "Lower back tightness on final set",
      });
      expect(debrief.status).toBe(200);

      const dash = await ctx.client.get("/api/dashboard");
      const body = dash.json<{
        overloadSuggestion: { recommendation: string; suggestedSkill?: string };
      }>();
      expect(body.overloadSuggestion.recommendation).toBe("deload_mobility");
      expect(body.overloadSuggestion.suggestedSkill).toBe("mobility-recovery");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
