import { describe, expect, it } from "vitest";
import { addDaysIso, getTodayEt } from "../helpers/date.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 4 — Scenario 13 (Bonus): Progressive Overload Anti-Plateau & Deload Arc", () => {
  it("progresses +5 lbs on same-exercise 2x RPE<=6, maintains across different exercises, ignores Garmin act.name bait, and deloads on debrief soreness + low HRV + RPE 9", async () => {
    const ctx = await createIsolatedApp({
      withGarminMock: true,
      appStateOverrides: {
        baseline_hrv: 45,
        last_overnight_hrv: 45,
      },
    });
    try {
      const today = getTodayEt();

      // 1. Cross-exercise low RPE logs -> MUST stay "maintain" (NEW-1 guard)
      ctx.db.sqlite
        .prepare(
          `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES ('bm-x1', ?, 'strength', 'Push-up', 180, 12, 5, 'player')`,
        )
        .run(addDaysIso(today, -4));
      ctx.db.sqlite
        .prepare(
          `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES ('bm-x2', ?, 'strength', 'Cable Row', 90, 10, 6, 'player')`,
        )
        .run(addDaysIso(today, -2));

      const dashCross = await ctx.client.get("/api/dashboard");
      expect(
        dashCross.json<{ overloadSuggestion: { recommendation: string } }>().overloadSuggestion
          .recommendation,
      ).toBe("maintain");

      // 2. Same exercise logs RPE 6 then RPE 5 -> +5 lbs progress suggestion
      ctx.db.sqlite
        .prepare(
          `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES ('bm-same-a', ?, 'strength', 'Goblet Squat', 45, 10, 6, 'player')`,
        )
        .run(addDaysIso(today, -3));
      ctx.db.sqlite
        .prepare(
          `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES ('bm-same-b', ?, 'strength', 'Goblet Squat', 45, 10, 5, 'player')`,
        )
        .run(addDaysIso(today, -1));

      const dashProg = await ctx.client.get("/api/dashboard");
      const prog = dashProg.json<{
        overloadSuggestion: { recommendation: string; weightDeltaLbs: number; exerciseName?: string };
      }>().overloadSuggestion;
      expect(prog.recommendation).toBe("progress");
      expect(prog.weightDeltaLbs).toBe(5);
      expect(prog.exerciseName).toBe("Goblet Squat");

      // 3. Garmin activity named "Sore Legs" + low HRV + high RPE (no user soreness note) -> NOT deloaded
      ctx.garminMock!.state.hrvLastNight = 31;
      ctx.garminMock!.state.hrvBaselineLow = 40;
      ctx.garminMock!.state.hrvBaselineUpper = 50; // avg 45 -> -31%
      ctx.garminMock!.state.activities = [
        {
          activityId: "gm-sore-s13",
          activityName: "Sore Legs Exhausted",
          activityType: { typeKey: "walking" },
          startTimeGMT: `${today}T13:00:00.000Z`,
          duration: 1200,
        },
      ];
      const sync = await ctx.client.postJson("/api/garmin/sync", { localDate: today });
      expect(sync.status).toBe(200);
      expect(ctx.db.getActivityLogs().every((l) => l.trainer_note === null)).toBe(true);

      const sessionRes = await ctx.client.postJson("/api/sessions", {
        skillUsed: "morning-strength",
        scheduledDate: today,
        mainVideoIds: ["vid-str-3"],
      });
      const { sessionId } = sessionRes.json<{ sessionId: string }>();

      // Debrief with RPE 9 but NO soreness note -> still NOT deload_mobility
      // Wait: test both before & after soreness note via direct debrief with soreness note!
      const debrief = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, {
        rpe: 9,
        exerciseName: "Deadlift",
        weight: 185,
        reps: 5,
        category: "strength",
        trainerNote: "Lower back feels sore and tight after final set",
      });
      expect(debrief.status).toBe(200);

      // 4. Now HRV dropped >=15% + RPE 9 + user debrief soreness note -> deload_mobility!
      const dashDeload = await ctx.client.get("/api/dashboard");
      const deload = dashDeload.json<{
        overloadSuggestion: { recommendation: string; suggestedSkill?: string };
      }>().overloadSuggestion;
      expect(deload.recommendation).toBe("deload_mobility");
      expect(deload.suggestedSkill).toBe("mobility-recovery");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
