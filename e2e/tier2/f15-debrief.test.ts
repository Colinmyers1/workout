import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-15: Post-Workout Debrief Boundaries", () => {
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
    ctx.db.ensureAppState({
      current_streak: 0,
      ramp_completed_mornings: 0,
      weekly_strength_count: 0,
      last_active_date: null,
    });
  });

  it("returns alreadyCompleted: true on duplicate debrief without double-counting", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const first = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, { rpe: 6 });
    expect(first.status).toBe(200);
    expect(first.json<{ alreadyCompleted: boolean }>().alreadyCompleted).toBe(false);

    const second = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, { rpe: 8 });
    expect(second.status).toBe(200);
    expect(second.json<{ alreadyCompleted: boolean }>().alreadyCompleted).toBe(true);

    expect(ctx.db.getActivityLogs().length).toBe(1);
    expect(ctx.db.getAppState()?.current_streak).toBe(1);
    expect(ctx.db.getAppState()?.ramp_completed_mornings).toBe(1);
  });

  it("rejects weight <= 0 or > 2000 with 400", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    for (const badWeight of [0, -10, 2001]) {
      const res = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, {
        rpe: 6,
        exerciseName: "Deadlift",
        weight: badWeight,
        reps: 5,
      });
      expect(res.status, `Expected 400 for weight=${badWeight}`).toBe(400);
    }
  });

  it("rejects reps 0 or 501 with 400", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    for (const badReps of [0, 501]) {
      const res = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, {
        rpe: 6,
        exerciseName: "Push-up",
        weight: 100,
        reps: badReps,
      });
      expect(res.status, `Expected 400 for reps=${badReps}`).toBe(400);
    }
  });

  it("rejects rpe outside 1..10 with 400", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    for (const badRpe of [0, 11]) {
      const res = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, {
        rpe: badRpe,
      });
      expect(res.status).toBe(400);
    }
  });

  it("rejects trainerNote > 1000 chars with 400", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const res = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, {
      rpe: 6,
      trainerNote: "n".repeat(1001),
    });
    expect(res.status).toBe(400);
  });
});
