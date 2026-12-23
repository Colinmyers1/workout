import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getTodayEt } from "../helpers/date.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-21: Snooze/Defer & Rest Day Intents", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp({ withOllamaMock: true });
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.ollamaMock!.reset();
    ctx.db.sqlite.exec("DELETE FROM chat_messages; DELETE FROM workout_sessions;");
    ctx.db.ensureAppState({
      deferred_to_evening_date: null,
      rest_day_date: null,
      current_streak: 4,
    });
  });

  it("defers today's pending session to evening via PATCH /api/state", async () => {
    const today = getTodayEt();
    const created = await ctx.client.postJson("/api/sessions", {
      skillUsed: "morning-strength",
      scheduledDate: today,
    });
    const { sessionId } = created.json<{ sessionId: string }>();

    const res = await ctx.client.patchJson("/api/state", { deferToEvening: true });
    expect(res.status).toBe(200);
    expect(
      res.json<{ appState: { deferredToEveningDate: string | null } }>().appState
        .deferredToEveningDate,
    ).toBe(today);

    const sessionRow = ctx.db.getSessions().find((s) => s.id === sessionId);
    expect(sessionRow?.status).toBe("deferred_evening");
  });

  it("marks rest day via PATCH /api/state and preserves current_streak", async () => {
    const today = getTodayEt();
    const res = await ctx.client.patchJson("/api/state", { markRestDay: true });
    expect(res.status).toBe(200);
    const data = res.json<{
      appState: { restDayDate: string | null; currentStreak: number };
    }>();
    expect(data.appState.restDayDate).toBe(today);
    expect(data.appState.currentStreak).toBe(4);
  });

  it("handles chat 'tonight' / 'after work' defer intent via POST /api/chat", async () => {
    const today = getTodayEt();
    ctx.ollamaMock!.state.responseText =
      "Understood. Moving today's session to the evening window.";
    const res = await ctx.client.postJson("/api/chat", {
      message: "Moving today's workout to tonight after work",
    });
    expect(res.status).toBe(200);
    expect(ctx.db.getAppState()?.deferred_to_evening_date).toBe(today);
  });

  it("handles chat 'rest day' intent via POST /api/chat", async () => {
    const today = getTodayEt();
    ctx.ollamaMock!.state.responseText =
      "Rest day noted. Your streak remains protected.";
    const res = await ctx.client.postJson("/api/chat", {
      message: "Take a rest day today",
    });
    expect(res.status).toBe(200);
    expect(ctx.db.getAppState()?.rest_day_date).toBe(today);
  });

  it("executes repeated defer and rest day updates idempotently", async () => {
    const today = getTodayEt();
    await ctx.client.patchJson("/api/state", { deferToEvening: true });
    const repeatDefer = await ctx.client.patchJson("/api/state", { deferToEvening: true });
    expect(repeatDefer.status).toBe(200);
    expect(ctx.db.getAppState()?.deferred_to_evening_date).toBe(today);

    await ctx.client.patchJson("/api/state", { markRestDay: true });
    const repeatRest = await ctx.client.patchJson("/api/state", { markRestDay: true });
    expect(repeatRest.status).toBe(200);
    expect(ctx.db.getAppState()?.rest_day_date).toBe(today);
  });
});
