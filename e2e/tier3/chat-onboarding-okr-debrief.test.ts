import { describe, expect, it } from "vitest";
import { addDaysIso, getTodayEt } from "../helpers/date.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 3 — Chat Proposals, Onboarding OKR Pacing, Debrief Idempotency & Streak Freeze", () => {
  it("Pair 10: Chat proposal reject vs confirm gates DB writes and refreshes dashboard state", async () => {
    const ctx = await createIsolatedApp({ withOllamaMock: true });
    try {
      ctx.ollamaMock!.state.responseText = "Proposal prepared for your review.";

      const p1 = await ctx.client.postJson("/api/chat", {
        message: "Set target weekly intensity mins to 210",
      });
      expect(p1.status).toBe(200);
      const b1 = p1.json<{
        conversationId: string;
        dashboardUpdated: boolean;
        assistantMessage: {
          id: string;
          actionStatus: string;
          proposedAction: { type: string } | null;
        };
      }>();
      expect(b1.dashboardUpdated).toBe(false);
      expect(b1.assistantMessage.actionStatus).toBe("pending");
      expect(b1.assistantMessage.proposedAction?.type).toBe("update_athlete_profile");

      const rejectRes = await ctx.client.postJson("/api/chat/confirm", {
        messageId: b1.assistantMessage.id,
        decision: "reject",
      });
      expect(rejectRes.status).toBe(200);
      expect(rejectRes.json<{ dashboardUpdated: boolean }>().dashboardUpdated).toBe(false);

      const dashAfterReject = await ctx.client.get("/api/dashboard");
      expect(
        dashAfterReject.json<{
          appState: { athleteProfileJson: { targetWeeklyIntensityMins?: number } | null };
        }>().appState.athleteProfileJson?.targetWeeklyIntensityMins,
      ).toBeUndefined();

      const p2 = await ctx.client.postJson("/api/chat", {
        conversationId: b1.conversationId,
        message: "Set target weekly intensity mins to 210",
      });
      const b2 = p2.json<{ assistantMessage: { id: string } }>();
      const confirmRes = await ctx.client.postJson("/api/chat/confirm", {
        messageId: b2.assistantMessage.id,
        decision: "confirm",
      });
      expect(confirmRes.status).toBe(200);
      expect(confirmRes.json<{ dashboardUpdated: boolean }>().dashboardUpdated).toBe(true);

      const dashAfterConfirm = await ctx.client.get("/api/dashboard");
      const summary = dashAfterConfirm.json<{
        appState: { athleteProfileJson: { targetWeeklyIntensityMins?: number } | null };
      }>();
      expect(summary.appState.athleteProfileJson?.targetWeeklyIntensityMins).toBe(210);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 11: Onboarding chat -> confirm OKR proposal -> OKR board pacing & Control Room update", async () => {
    const ctx = await createIsolatedApp({ withOllamaMock: true });
    try {
      ctx.ollamaMock!.state.responseText = "Ready for Day-0 onboarding.";
      const initRes = await ctx.client.postJson("/api/chat", {
        message: "Run Day-0 Onboarding",
      });
      expect(initRes.status).toBe(200);
      const { conversationId } = initRes.json<{ conversationId: string }>();

      const okrChat = await ctx.client.postJson("/api/chat", {
        conversationId,
        message: "Create my quarterly OKR: Build 12-week aerobic base",
      });
      expect(okrChat.status).toBe(200);
      const okrMsg = okrChat.json<{
        assistantMessage: {
          id: string;
          actionStatus: string;
          proposedAction: { type: string } | null;
        };
      }>().assistantMessage;
      expect(okrMsg.actionStatus).toBe("pending");
      expect(okrMsg.proposedAction?.type).toBe("upsert_okr");
      expect(ctx.db.getObjectives().length).toBe(0);

      const confirm = await ctx.client.postJson("/api/chat/confirm", {
        messageId: okrMsg.id,
        decision: "confirm",
      });
      expect(confirm.status).toBe(200);
      expect(ctx.db.getObjectives().length).toBe(1);
      expect(ctx.db.getKeyResults().length).toBeGreaterThanOrEqual(1);

      const dash = await ctx.client.get("/api/dashboard");
      const summary = dash.json<{
        objectives: Array<{
          objective: { title: string; status: string };
          pacing: { percentComplete: number; expectedPacePercent: number; status: string };
        }>;
      }>();
      expect(summary.objectives.length).toBe(1);
      expect(summary.objectives[0].objective.title).toContain("Build 12-week aerobic base");
      expect(["ahead", "on_track", "behind", "achieved"]).toContain(
        summary.objectives[0].pacing.status,
      );

      const html = await ctx.client.get("/");
      expect(html.status).toBe(200);
      expect(html.text).toContain("Build 12-week aerobic base");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 12: PATCH /api/sessions/[id] completed -> duplicate POST debrief preserves completedAt & zero double-count", async () => {
    const ctx = await createIsolatedApp({
      appStateOverrides: {
        ramp_mode_enabled: 1,
        ramp_completed_mornings: 0,
        current_streak: 0,
        weekly_strength_count: 0,
      },
    });
    try {
      const created = await ctx.client.postJson("/api/sessions", {
        skillUsed: "morning-strength",
        mainVideoIds: ["vid-str-1"],
      });
      expect(created.status).toBe(201);
      const { sessionId } = created.json<{ sessionId: string }>();

      const patch = await ctx.client.patchJson(`/api/sessions/${sessionId}`, {
        status: "completed",
      });
      expect(patch.status).toBe(200);
      const completedAt = patch.json<{ session: { completedAt: string | null } }>().session
        .completedAt;
      expect(completedAt).not.toBeNull();

      const dupDebrief = await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, {
        rpe: 7,
        trainerNote: "Duplicate debrief attempt",
      });
      expect(dupDebrief.status).toBe(200);
      const dBody = dupDebrief.json<{
        alreadyCompleted: boolean;
        session: { completedAt: string | null };
        appState: { currentStreak: number; rampCompletedMornings: number; weeklyStrengthCount: number };
      }>();
      expect(dBody.alreadyCompleted).toBe(true);
      expect(dBody.session.completedAt).toBe(completedAt);
      expect(dBody.appState.currentStreak).toBe(1);
      expect(dBody.appState.rampCompletedMornings).toBe(1);
      expect(dBody.appState.weeklyStrengthCount).toBe(1);
      expect(ctx.db.getActivityLogs().length).toBe(1);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 13: PATCH /api/state manual activity earns streak freeze at day 7 and consumes on gap=2", async () => {
    const ctx = await createIsolatedApp();
    try {
      const today = getTodayEt();
      ctx.db.ensureAppState({
        current_streak: 6,
        longest_streak: 6,
        streak_freezes: 0,
        last_active_date: addDaysIso(today, -1),
      });

      const earn = await ctx.client.patchJson("/api/state", {
        logManualActivity: {
          category: "strength",
          durationMin: 20,
          localDate: today,
          rpe: 6,
        },
      });
      expect(earn.status).toBe(200);
      const earnState = earn.json<{
        appState: { currentStreak: number; streakFreezes: number };
      }>().appState;
      expect(earnState.currentStreak).toBe(7);
      expect(earnState.streakFreezes).toBe(1);

      // Simulate 1 missed day (gap=2) before logging again
      ctx.db.sqlite.exec("DELETE FROM activity_logs;");
      ctx.db.ensureAppState({
        last_active_date: addDaysIso(today, -2),
      });

      const consume = await ctx.client.patchJson("/api/state", {
        logManualActivity: {
          category: "mobility",
          durationMin: 15,
          localDate: today,
          rpe: 4,
        },
      });
      expect(consume.status).toBe(200);
      const consumeState = consume.json<{
        appState: { currentStreak: number; streakFreezes: number };
      }>().appState;
      expect(consumeState.currentStreak).toBe(8);
      expect(consumeState.streakFreezes).toBe(0);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
