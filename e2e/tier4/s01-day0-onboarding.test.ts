import { describe, expect, it } from "vitest";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 4 — Scenario 1: Day-0 Fresh Start Onboarding", () => {
  it("completes Day-0 onboarding via chat proposals + confirmation and populates Control Room & OKR Board", async () => {
    const ctx = await createIsolatedApp({
      withOllamaMock: true,
      appStateOverrides: {
        ramp_mode_enabled: 0,
        baseline_hrv: null,
        athlete_profile_json: null,
      },
    });
    try {
      ctx.ollamaMock!.state.responseText =
        "Welcome to PathFit. Let us establish your baseline, 90-day objectives, and morning ramp.";

      // 1. Fresh DB -> Control Room prompts onboarding & dashboard has zero objectives/baseline
      const initialDash = await ctx.client.get("/api/dashboard");
      expect(initialDash.status).toBe(200);
      const d0 = initialDash.json<{
        baseline: unknown;
        objectives: unknown[];
      }>();
      expect(d0.baseline).toBeNull();
      expect(d0.objectives.length).toBe(0);

      const initialHtml = await ctx.client.get("/");
      expect(initialHtml.status).toBe(200);
      expect(initialHtml.text).toMatch(/onboard|No active 90-day objectives|Day-0/i);

      // 2. Initiate onboarding chat
      const startChat = await ctx.client.postJson("/api/chat", {
        message: "Run Day-0 Onboarding",
      });
      expect(startChat.status).toBe(200);
      const { conversationId } = startChat.json<{ conversationId: string }>();

      // 3. Propose & confirm baseline snapshot
      const baseTurn = await ctx.client.postJson("/api/chat", {
        conversationId,
        message: "Save my baseline: weight 185, resting hr 54, baseline_hrv 50, who 120",
      });
      expect(baseTurn.status).toBe(200);
      const baseMsg = baseTurn.json<{
        assistantMessage: { id: string; actionStatus: string; proposedAction: { type: string } | null };
      }>().assistantMessage;
      expect(baseMsg.actionStatus).toBe("pending");
      expect(baseMsg.proposedAction?.type).toBe("save_baseline");
      expect(ctx.db.getBaselines().length).toBe(0);

      const confirmBase = await ctx.client.postJson("/api/chat/confirm", {
        messageId: baseMsg.id,
        decision: "confirm",
      });
      expect(confirmBase.status).toBe(200);
      expect(ctx.db.getBaselines().length).toBe(1);

      // 4. Propose & confirm 2 OKRs
      for (const title of [
        "Build 12-week aerobic consistency",
        "Lower-body kettlebell strength base",
      ]) {
        const okrTurn = await ctx.client.postJson("/api/chat", {
          conversationId,
          message: `Create quarterly OKR: ${title}`,
        });
        expect(okrTurn.status).toBe(200);
        const okrMsg = okrTurn.json<{
          assistantMessage: { id: string; actionStatus: string; proposedAction: { type: string } | null };
        }>().assistantMessage;
        expect(okrMsg.actionStatus).toBe("pending");
        expect(okrMsg.proposedAction?.type).toBe("upsert_okr");

        const confirmOkr = await ctx.client.postJson("/api/chat/confirm", {
          messageId: okrMsg.id,
          decision: "confirm",
        });
        expect(confirmOkr.status).toBe(200);
      }

      // 5. Propose & confirm 2-week ramp opt-in
      const rampTurn = await ctx.client.postJson("/api/chat", {
        conversationId,
        message: "Enable the 2-week ramp mode",
      });
      expect(rampTurn.status).toBe(200);
      const rampMsg = rampTurn.json<{
        assistantMessage: { id: string; actionStatus: string };
      }>().assistantMessage;
      expect(rampMsg.actionStatus).toBe("pending");

      const confirmRamp = await ctx.client.postJson("/api/chat/confirm", {
        messageId: rampMsg.id,
        decision: "confirm",
      });
      expect(confirmRamp.status).toBe(200);

      // 6. Control Room & Dashboard reflect live state
      const liveDash = await ctx.client.get("/api/dashboard");
      expect(liveDash.status).toBe(200);
      const live = liveDash.json<{
        baseline: { weightLbs: number | null };
        appState: { rampModeEnabled: boolean; baselineHrv: number | null };
        objectives: Array<{ objective: { title: string } }>;
      }>();
      expect(live.baseline.weightLbs).toBe(185);
      expect(live.appState.rampModeEnabled).toBe(true);
      expect(live.appState.baselineHrv).toBe(50);
      expect(live.objectives.length).toBe(2);

      const liveHtml = await ctx.client.get("/");
      expect(liveHtml.status).toBe(200);
      expect(liveHtml.text).toContain("Build 12-week aerobic consistency");
      expect(liveHtml.text).toContain("Lower-body kettlebell strength base");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
