import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 2 — F-14: Session Status Transition Integrity & Error Cases", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp();
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.db.sqlite.exec("DELETE FROM activity_logs; DELETE FROM workout_sessions;");
    ctx.db.ensureAppState({
      current_streak: 0,
      ramp_completed_mornings: 0,
      weekly_strength_count: 0,
      last_active_date: null,
    });
  });

  it("returns 409 Conflict on invalid completed -> skipped transition (NEW-3)", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    await ctx.client.patchJson(`/api/sessions/${sessionId}`, { status: "completed" });
    const res = await ctx.client.patchJson(`/api/sessions/${sessionId}`, { status: "skipped" });
    expect(res.status).toBe(409);
  });

  it("returns 409 Conflict on invalid completed -> deferred_evening transition (NEW-3)", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    await ctx.client.patchJson(`/api/sessions/${sessionId}`, { status: "completed" });
    const res = await ctx.client.patchJson(`/api/sessions/${sessionId}`, {
      status: "deferred_evening",
    });
    expect(res.status).toBe(409);
  });

  it("preserves completedAt and does not double-count streak/ramp/logs on double-complete (W-16b)", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const r1 = await ctx.client.patchJson(`/api/sessions/${sessionId}`, { status: "completed" });
    const c1 = r1.json<{ session: { completedAt: unknown } }>().session.completedAt;
    await new Promise((r) => setTimeout(r, 25));

    const r2 = await ctx.client.patchJson(`/api/sessions/${sessionId}`, { status: "completed" });
    const c2 = r2.json<{ session: { completedAt: unknown } }>().session.completedAt;

    expect(c2).toEqual(c1);
    expect(ctx.db.getActivityLogs().length).toBe(1);
    expect(ctx.db.getAppState()?.current_streak).toBe(1);
    expect(ctx.db.getAppState()?.ramp_completed_mornings).toBe(1);
  });

  it("rejects invalid status string with 400", async () => {
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      mainVideoIds: ["vid-str-1"],
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const res = await ctx.client.patchJson(`/api/sessions/${sessionId}`, {
      status: "invalid_status",
    });
    expect(res.status).toBe(400);
  });

  it("returns 404 when patching nonexistent valid-format session ID", async () => {
    const res = await ctx.client.patchJson(
      "/api/sessions/sess-00000000-0000-4000-8000-000000000000",
      { status: "skipped" },
    );
    expect(res.status).toBe(404);
  });
});
