import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 4 — Scenario 6: Last-Call Streak Saver & Streak Freeze Recovery", () => {
  it("earns freeze at day 7, misses 1 day, fires last_call at 20:30 ET, and preserves streak via freeze consumption", async () => {
    const ctx = await createIsolatedApp({
      withWebPushMock: true,
      appStateOverrides: {
        current_streak: 6,
        longest_streak: 6,
        streak_freezes: 0,
        last_active_date: "2026-01-13",
      },
    });
    try {
      const device = ctx.webPushMock!.createDeviceSubscription("/push/s06");
      await ctx.client.postJson("/api/push/subscribe", {
        endpoint: device.endpoint,
        keys: { p256dh: device.p256dh, auth: device.auth },
      });

      // 1. Day 7 activity earns 1 streak freeze
      const day7 = await ctx.client.patchJson("/api/state", {
        logManualActivity: {
          category: "strength",
          durationMin: 20,
          localDate: "2026-01-14",
          rpe: 6,
        },
      });
      expect(day7.status).toBe(200);
      expect(day7.json<{ appState: { currentStreak: number; streakFreezes: number } }>().appState).toMatchObject({
        currentStreak: 7,
        streakFreezes: 1,
      });

      // 2. Miss 2026-01-15 completely; on 2026-01-16 at 20:30 EST (2026-01-17T01:30:00Z), last_call fires
      const tick = await runPathfitTick(
        ["--slot", "last_call", "--now", "2026-01-17T01:30:00Z"],
        {
          PATHFIT_DB_PATH: ctx.dbPath,
          PATHFIT_LLM_MODE: "none",
          PATHFIT_NOTIFIER: "webpush",
          VAPID_PUBLIC_KEY: ctx.vapidKeys!.publicKey,
          VAPID_PRIVATE_KEY: ctx.vapidKeys!.privateKey,
          VAPID_SUBJECT: "mailto:owner@example.com",
          NODE_EXTRA_CA_CERTS: ctx.webPushMock!.certPath,
        },
      );
      expect(tick.exitCode).toBe(0);

      expect(ctx.webPushMock!.deliveries.length).toBe(1);
      expect(ctx.webPushMock!.deliveries[0].decryptedJson?.body).toBe(
        ZERO_PHI_COPY_TABLE.last_call.body,
      );

      const saver = ctx.db
        .getSessions()
        .find((s) => s.scheduled_date === "2026-01-16" && s.slot === "last_call");
      expect(saver).toBeDefined();
      expect(saver!.skill_used).toBe("streak-saver");

      // 3. Completing 10m streak saver consumes 1 freeze (gap=2) and preserves streak (7 -> 8)
      const debrief = await ctx.client.postJson(`/api/sessions/${saver!.id}/debrief`, {
        rpe: 4,
      });
      expect(debrief.status).toBe(200);
      const finalState = debrief.json<{
        appState: { currentStreak: number; longestStreak: number; streakFreezes: number };
      }>().appState;
      expect(finalState.currentStreak).toBe(8);
      expect(finalState.longestStreak).toBe(8);
      expect(finalState.streakFreezes).toBe(0);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
