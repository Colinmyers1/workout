import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { OWNER_EMAIL, PHI_CANARY_STRINGS, TEST_GARMIN_API_KEY, ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 4 — Scenario 3: Sleep Drop Recovery Morning", () => {
  it("downgrades to mobility-recovery on low sleep + HRV drop, sends zero-PHI push, shows clay alerts, and renders clean player", async () => {
    const ctx = await createIsolatedApp({
      withGarminMock: true,
      withWebPushMock: true,
      appStateOverrides: {
        ramp_mode_enabled: 0,
        baseline_hrv: 45,
        athlete_profile_json: JSON.stringify({ injuriesOrNotes: "left knee pain" }),
      },
    });
    try {
      const device = ctx.webPushMock!.createDeviceSubscription("/push/s03");
      await ctx.client.postJson("/api/push/subscribe", {
        endpoint: device.endpoint,
        keys: { p256dh: device.p256dh, auth: device.auth },
      });

      ctx.garminMock!.state.sleepHours = 5.2;
      ctx.garminMock!.state.hrvLastNight = 31;
      ctx.garminMock!.state.hrvBaselineLow = 40;
      ctx.garminMock!.state.hrvBaselineUpper = 50; // avg 45 -> -31.1%

      const tick = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"],
        {
          PATHFIT_DB_PATH: ctx.dbPath,
          GARMIN_API_BASE_URL: ctx.garminMock!.baseUrl,
          GARMIN_PERSONAL_API_KEY: TEST_GARMIN_API_KEY,
          PATHFIT_LLM_MODE: "none",
          PATHFIT_NOTIFIER: "webpush",
          VAPID_PUBLIC_KEY: ctx.vapidKeys!.publicKey,
          VAPID_PRIVATE_KEY: ctx.vapidKeys!.privateKey,
          VAPID_SUBJECT: "mailto:owner@example.com",
          NODE_EXTRA_CA_CERTS: ctx.webPushMock!.certPath,
        },
      );
      expect(tick.exitCode).toBe(0);

      const sessions = ctx.db.getSessions();
      expect(sessions.length).toBe(1);
      expect(sessions[0].skill_used).toBe("mobility-recovery");

      // Zero-PHI push check
      expect(ctx.webPushMock!.deliveries.length).toBe(1);
      const decrypted = ctx.webPushMock!.deliveries[0].decryptedJson!;
      expect(decrypted.body).toBe(ZERO_PHI_COPY_TABLE.morning_ready.body);
      const pushSerialized = JSON.stringify(decrypted);
      for (const forbidden of [...PHI_CANARY_STRINGS, "5.2", "31", "45"]) {
        expect(pushSerialized).not.toContain(forbidden);
      }

      // Control Room displays readiness values & clay recovery alerts
      const dash = await ctx.client.get("/api/dashboard");
      expect(dash.status).toBe(200);
      const summary = dash.json<{
        recommendation: { skill: string; downgradedForRecovery: boolean };
        appState: { lastOvernightSleepHours: number; lastOvernightHrv: number };
      }>();
      expect(summary.recommendation.downgradedForRecovery).toBe(true);
      expect(summary.recommendation.skill).toBe("mobility-recovery");
      expect(summary.appState.lastOvernightSleepHours).toBeCloseTo(5.2, 1);
      expect(summary.appState.lastOvernightHrv).toBe(31);

      const homeHtml = await ctx.client.get("/");
      expect(homeHtml.status).toBe(200);
      expect(homeHtml.text).toContain("5.2");
      expect(homeHtml.text).toContain("pill-clay");

      // Workout player opens cleanly with zero PHI leak
      const playerHtml = await ctx.client.get(`/s/${sessions[0].id}`);
      expect(playerHtml.status).toBe(200);
      expect(playerHtml.text).not.toContain(OWNER_EMAIL);
      expect(playerHtml.text).not.toContain("left knee pain");
      expect(playerHtml.text).not.toContain("lastOvernightSleepHours");
      expect(playerHtml.text).not.toContain("lastOvernightHrv");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
