import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-14: Session Status Transition API", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM activity_logs; DELETE FROM workout_sessions;");
    ctx.db.sqlite.exec("UPDATE videos SET last_played_at = NULL;");
    ctx.db.ensureAppState({
      ramp_mode_enabled: 1,
      ramp_completed_mornings: 0,
      current_streak: 0,
      longest_streak: 0,
      weekly_intensity_mins: 0,
      weekly_strength_count: 0,
      last_active_date: null,
    });
  });

  it("transitions pending -> completed and executes full completion side effects", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      warmupVideoId: "vid-warmup-1",
      mainVideoIds: ["vid-str-1"],
      cooldownVideoId: "vid-cooldown-1",
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const patch = await ctx.client.patchJson(`/api/sessions/${sessionId}`, {
      status: "completed",
    });
    expect(patch.status).toBe(200);
    expect(patch.json<{ session: { status: string; completedAt: unknown } }>().session.status).toBe(
      "completed",
    );
    expect(
      patch.json<{ session: { completedAt: unknown } }>().session.completedAt,
    ).not.toBeNull();

    const logs = ctx.db.getActivityLogs();
    expect(logs.length).toBe(1);
    expect(logs[0].session_id).toBe(sessionId);

    const state = ctx.db.getAppState()!;
    expect(state.current_streak).toBe(1);
    expect(state.weekly_strength_count).toBe(1);
    expect(state.ramp_completed_mornings).toBe(1);
  });

  it("transitions pending -> deferred_evening", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      bucket: "strength",
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const patch = await ctx.client.patchJson(`/api/sessions/${sessionId}`, {
      status: "deferred_evening",
    });
    expect(patch.status).toBe(200);
    expect(patch.json<{ session: { status: string } }>().session.status).toBe("deferred_evening");
  });

  it("transitions pending -> skipped", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "cardio-hiit",
      bucket: "cardio",
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const patch = await ctx.client.patchJson(`/api/sessions/${sessionId}`, {
      status: "skipped",
    });
    expect(patch.status).toBe(200);
    expect(patch.json<{ session: { status: string } }>().session.status).toBe("skipped");
  });

  it("transitions deferred_evening -> completed", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      bucket: "strength",
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    await ctx.client.patchJson(`/api/sessions/${sessionId}`, { status: "deferred_evening" });
    const done = await ctx.client.patchJson(`/api/sessions/${sessionId}`, {
      status: "completed",
    });
    expect(done.status).toBe(200);
    expect(done.json<{ session: { status: string } }>().session.status).toBe("completed");
    expect(ctx.db.getActivityLogs().length).toBe(1);
  });

  it("handles completed -> completed idempotently", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      bucket: "strength",
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const first = await ctx.client.patchJson(`/api/sessions/${sessionId}`, {
      status: "completed",
    });
    const firstCompletedAt = first.json<{ session: { completedAt: unknown } }>().session.completedAt;

    const second = await ctx.client.patchJson(`/api/sessions/${sessionId}`, {
      status: "completed",
    });
    expect(second.status).toBe(200);
    expect(second.json<{ session: { completedAt: unknown } }>().session.completedAt).toEqual(
      firstCompletedAt,
    );
    expect(ctx.db.getActivityLogs().length).toBe(1);
  });
});
