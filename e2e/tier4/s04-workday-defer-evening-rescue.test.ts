import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { TEST_GARMIN_API_KEY, ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 4 — Scenario 4: Busy Workday Defer -> Evening Rescue", () => {
  it("defers morning session via chat, silences five_min_nudge, re-syncs stale Garmin at evening_retry, and wins day on debrief", async () => {
    const ctx = await createIsolatedApp({
      withGarminMock: true,
      withOllamaMock: true,
      withWebPushMock: true,
      serverOptions: { llmMode: "ollama" },
    });
    try {
      const device = ctx.webPushMock!.createDeviceSubscription("/push/s04");
      await ctx.client.postJson("/api/push/subscribe", {
        endpoint: device.endpoint,
        keys: { p256dh: device.p256dh, auth: device.auth },
      });

      const dash = await ctx.client.get("/api/dashboard");
      const todayEt = dash.json<{ todayEt: string }>().todayEt;

      const tickEnv = {
        PATHFIT_DB_PATH: ctx.dbPath,
        GARMIN_API_BASE_URL: ctx.garminMock!.baseUrl,
        GARMIN_PERSONAL_API_KEY: TEST_GARMIN_API_KEY,
        PATHFIT_LLM_MODE: "none",
        PATHFIT_NOTIFIER: "webpush",
        VAPID_PUBLIC_KEY: ctx.vapidKeys!.publicKey,
        VAPID_PRIVATE_KEY: ctx.vapidKeys!.privateKey,
        VAPID_SUBJECT: "mailto:owner@example.com",
        NODE_EXTRA_CA_CERTS: ctx.webPushMock!.certPath,
      };

      const morningNow = `${todayEt}T11:45:00Z`;
      const nudgeNow = `${todayEt}T12:05:00Z`;
      const eveningNow = `${todayEt}T22:45:00Z`;

      // 1. Morning dispatch creates morning session
      const m = await runPathfitTick(["--slot", "morning_dispatch", "--now", morningNow], tickEnv);
      expect(m.exitCode).toBe(0);
      expect(ctx.db.getSessions().length).toBe(1);

      // 2. Owner replies "tonight" in Coach Chat
      const chatRes = await ctx.client.postJson("/api/chat", {
        message: "tonight",
      });
      expect(chatRes.status).toBe(200);
      expect(ctx.db.getAppState()?.deferred_to_evening_date).toBe(todayEt);

      // 3. five_min_nudge at 07:05 is silent
      ctx.webPushMock!.reset();
      const nudge = await runPathfitTick(["--slot", "five_min_nudge", "--now", nudgeNow], tickEnv);
      expect(nudge.exitCode).toBe(0);
      expect(ctx.webPushMock!.deliveries.length).toBe(0);

      // 4. evening_retry finds stale Garmin (>30m since morning sync), re-syncs, creates rescue + 10m streak saver
      ctx.garminMock!.reset();
      ctx.db.ensureAppState({
        last_garmin_sync_at: Date.parse(eveningNow) - 2 * 3_600_000,
      });
      const evening = await runPathfitTick(
        ["--slot", "evening_retry", "--now", eveningNow],
        tickEnv,
      );
      expect(evening.exitCode).toBe(0);
      expect(ctx.garminMock!.requests.length).toBeGreaterThan(0);
      expect(ctx.webPushMock!.deliveries.length).toBe(1);
      expect(ctx.webPushMock!.deliveries[0].decryptedJson?.body).toBe(
        ZERO_PHI_COPY_TABLE.evening_ready.body,
      );

      const eveningSession = ctx.db.getSessions().find((s) => s.slot === "evening");
      const saverSession = ctx.db.getSessions().find((s) => s.slot === "last_call");
      expect(eveningSession).toBeDefined();
      expect(saverSession).toBeDefined();

      // 5. Debriefing evening rescue wins the day
      const debrief = await ctx.client.postJson(`/api/sessions/${eveningSession!.id}/debrief`, {
        rpe: 6,
        trainerNote: "Evening rescue felt smooth",
      });
      expect(debrief.status).toBe(200);
      expect(debrief.json<{ appState: { currentStreak: number } }>().appState.currentStreak).toBe(1);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
