import path from "node:path";
import { describe, expect, it } from "vitest";
import webpush from "web-push";
import { runPathfitTick } from "../helpers/cli.js";
import { TEST_GARMIN_API_KEY, ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import { createIsolatedApp } from "../helpers/fixtures.js";
import {
  createGarminMockServer,
  createOllamaMockServer,
  createWebPushMockServer,
} from "../helpers/mocks.js";

describe("Tier 3 — Scheduler, Defer, Evening Rescue, Rest Day & Last Call Pairwise Flows", () => {
  it("Pair 3: morning_dispatch -> chat defer 'tonight' -> silenced five_min_nudge -> evening_retry rescue", async () => {
    const ctx = await createIsolatedApp({
      withWebPushMock: true,
      withOllamaMock: true,
      serverOptions: { llmMode: "ollama" },
    });
    try {
      const device = ctx.webPushMock!.createDeviceSubscription("/push/p3");
      await ctx.client.postJson("/api/push/subscribe", {
        endpoint: device.endpoint,
        keys: { p256dh: device.p256dh, auth: device.auth },
      });

      const tickEnv = {
        PATHFIT_DB_PATH: ctx.dbPath,
        PATHFIT_LLM_MODE: "none",
        PATHFIT_NOTIFIER: "webpush",
        VAPID_PUBLIC_KEY: ctx.vapidKeys!.publicKey,
        VAPID_PRIVATE_KEY: ctx.vapidKeys!.privateKey,
        VAPID_SUBJECT: "mailto:owner@example.com",
        NODE_EXTRA_CA_CERTS: ctx.webPushMock!.certPath,
      };

      // Use real today ET so HTTP POST /api/chat defer aligns with tick localDate
      const dash = await ctx.client.get("/api/dashboard");
      const todayEt = dash.json<{ todayEt: string }>().todayEt;
      const morningNow = `${todayEt}T11:45:00Z`; // 06:45 EST / 07:45 EDT
      const nudgeNow = `${todayEt}T12:05:00Z`;
      const eveningNow = `${todayEt}T22:45:00Z`;

      const m = await runPathfitTick(["--slot", "morning_dispatch", "--now", morningNow], tickEnv);
      expect(m.exitCode).toBe(0);
      expect(ctx.webPushMock!.deliveries.length).toBe(1);
      expect(ctx.webPushMock!.deliveries[0].decryptedJson?.body).toBe(
        ZERO_PHI_COPY_TABLE.morning_ready.body,
      );

      // Defer via Coach Chat
      const chatRes = await ctx.client.postJson("/api/chat", {
        message: "Defer today's workout to tonight",
      });
      expect(chatRes.status).toBe(200);
      expect(ctx.db.getAppState()?.deferred_to_evening_date).toBe(todayEt);

      ctx.webPushMock!.reset();
      const nudge = await runPathfitTick(["--slot", "five_min_nudge", "--now", nudgeNow], tickEnv);
      expect(nudge.exitCode).toBe(0);
      expect(ctx.webPushMock!.deliveries.length).toBe(0);

      // Ensure Garmin sync is not marked stale relative to eveningNow (avoid 2026-12 vs today)
      ctx.db.ensureAppState({ last_garmin_sync_at: Date.parse(eveningNow) });
      const evening = await runPathfitTick(["--slot", "evening_retry", "--now", eveningNow], tickEnv);
      expect(evening.exitCode).toBe(0);
      expect(ctx.webPushMock!.deliveries.length).toBe(1);
      expect(ctx.webPushMock!.deliveries[0].decryptedJson?.body).toBe(
        ZERO_PHI_COPY_TABLE.evening_ready.body,
      );
      expect(ctx.db.getSessions().some((s) => s.slot === "evening")).toBe(true);
      expect(ctx.db.getSessions().some((s) => s.slot === "last_call")).toBe(true);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 4: evening_retry emits evening_win (0 LLM) after Garmin walk + YouTube +-45m dedup", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-t3-p4-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const garmin = await createGarminMockServer(teardown);
    const ollama = await createOllamaMockServer(teardown);
    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/p4");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-p4', ?, ?, ?, ?)`,
      )
      .run(device.endpoint, device.p256dh, device.auth, Date.now());

    // Pre-existing completed YouTube session at 15:00Z + overlapping Garmin walk within 30m
    const startMs = Date.parse("2026-01-15T15:00:00.000Z");
    db.sqlite
      .prepare(
        `INSERT INTO workout_sessions (id, scheduled_date, slot, skill_used, main_video_ids_json, status, completed_at, created_at) VALUES ('sess-11111111-1111-4111-8111-999999999999', '2026-01-15', 'morning', 'morning-strength', '["vid-str-1"]', 'completed', ?, ?)`,
      )
      .run(startMs + 900_000, startMs);
    db.sqlite
      .prepare(
        `INSERT INTO activity_logs (id, local_date, started_at, source, category, duration_sec, session_id) VALUES ('log-yt-p4', '2026-01-15', ?, 'youtube', 'strength', 900, 'sess-11111111-1111-4111-8111-999999999999')`,
      )
      .run(startMs);

    garmin.state.activities = [
      {
        activityId: "gm-walk-p4",
        activityName: "Afternoon Walk",
        activityType: { typeKey: "walking" },
        startTimeGMT: "2026-01-15T15:30:00.000Z", // +30m within +-45m window
        duration: 1200,
        averageHR: 112,
      },
    ];

    try {
      const env = {
        PATHFIT_DB_PATH: dbPath,
        GARMIN_API_BASE_URL: garmin.baseUrl,
        GARMIN_PERSONAL_API_KEY: TEST_GARMIN_API_KEY,
        PATHFIT_LLM_MODE: "ollama",
        OLLAMA_BASE_URL: ollama.baseUrl,
        PATHFIT_NOTIFIER: "webpush",
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: "mailto:owner@example.com",
        NODE_EXTRA_CA_CERTS: pushMock.certPath,
      };
      const sweep = await runPathfitTick(
        ["--slot", "daytime_sweep", "--now", "2026-01-15T22:30:00Z"],
        env,
      );
      expect(sweep.exitCode).toBe(0);
      expect(db.getActivityLogs().length).toBe(1); // dedup merged into existing YouTube log
      expect(db.getActivityLogs()[0].garmin_activity_id).toBe("gm-walk-p4");

      const evening = await runPathfitTick(
        ["--slot", "evening_retry", "--now", "2026-01-15T22:45:00Z"],
        env,
      );
      expect(evening.exitCode).toBe(0);
      expect(ollama.requests.length).toBe(0);
      expect(pushMock.deliveries.length).toBe(1);
      expect(pushMock.deliveries[0].decryptedJson?.body).toBe(
        ZERO_PHI_COPY_TABLE.evening_win.body,
      );
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("Pair 5: last_call fires after missed evening and creates 10m streak saver + zero-PHI push", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-t3-p5-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();
    db.ensureAppState({ last_garmin_sync_at: Date.parse("2026-01-15T22:40:00Z") });

    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/p5");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-p5', ?, ?, ?, ?)`,
      )
      .run(device.endpoint, device.p256dh, device.auth, Date.now());

    try {
      const env = {
        PATHFIT_DB_PATH: dbPath,
        PATHFIT_LLM_MODE: "none",
        PATHFIT_NOTIFIER: "webpush",
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: "mailto:owner@example.com",
        NODE_EXTRA_CA_CERTS: pushMock.certPath,
      };
      await runPathfitTick(["--slot", "evening_retry", "--now", "2026-01-15T22:45:00Z"], env);
      pushMock.reset();

      const lastCall = await runPathfitTick(
        ["--slot", "last_call", "--now", "2026-01-16T01:30:00Z"], // 20:30 EST on 2026-01-15
        env,
      );
      expect(lastCall.exitCode).toBe(0);
      expect(pushMock.deliveries.length).toBe(1);
      expect(pushMock.deliveries[0].decryptedJson?.body).toBe(ZERO_PHI_COPY_TABLE.last_call.body);
      expect(
        db.getSessions().some((s) => s.slot === "last_call" && s.skill_used === "streak-saver"),
      ).toBe(true);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("Pair 6: Rest day set via API -> pathfit-tick preserves streak and sends zero workout pushes", async () => {
    const ctx = await createIsolatedApp({
      withWebPushMock: true,
      appStateOverrides: {
        current_streak: 6,
        longest_streak: 6,
      },
    });
    try {
      const device = ctx.webPushMock!.createDeviceSubscription("/push/p6");
      await ctx.client.postJson("/api/push/subscribe", {
        endpoint: device.endpoint,
        keys: { p256dh: device.p256dh, auth: device.auth },
      });

      const restRes = await ctx.client.patchJson("/api/state", { markRestDay: true });
      expect(restRes.status).toBe(200);
      const todayEt = restRes.json<{ todayEt: string }>().todayEt;

      const tickEnv = {
        PATHFIT_DB_PATH: ctx.dbPath,
        PATHFIT_LLM_MODE: "none",
        PATHFIT_NOTIFIER: "webpush",
        VAPID_PUBLIC_KEY: ctx.vapidKeys!.publicKey,
        VAPID_PRIVATE_KEY: ctx.vapidKeys!.privateKey,
        VAPID_SUBJECT: "mailto:owner@example.com",
        NODE_EXTRA_CA_CERTS: ctx.webPushMock!.certPath,
      };
      await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", `${todayEt}T11:45:00Z`],
        tickEnv,
      );
      await runPathfitTick(
        ["--slot", "five_min_nudge", "--now", `${todayEt}T12:05:00Z`],
        tickEnv,
      );
      await runPathfitTick(
        ["--slot", "last_call", "--now", `${todayEt}T23:55:00Z`],
        tickEnv,
      );

      expect(ctx.webPushMock!.deliveries.length).toBe(0);
      expect(ctx.db.getSessions().length).toBe(0);
      expect(ctx.db.getAppState()?.current_streak).toBe(6);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 23: Manual activity >= 15m logged via PATCH /api/state suppresses last_call", async () => {
    const ctx = await createIsolatedApp({ withWebPushMock: true });
    try {
      const device = ctx.webPushMock!.createDeviceSubscription("/push/p23");
      await ctx.client.postJson("/api/push/subscribe", {
        endpoint: device.endpoint,
        keys: { p256dh: device.p256dh, auth: device.auth },
      });

      const dash = await ctx.client.get("/api/dashboard");
      const todayEt = dash.json<{ todayEt: string }>().todayEt;

      const logRes = await ctx.client.patchJson("/api/state", {
        logManualActivity: {
          category: "cardio",
          durationMin: 15,
          localDate: todayEt,
          trainerNote: "Brisk lunch walk",
        },
      });
      expect(logRes.status).toBe(200);

      const lastCall = await runPathfitTick(
        ["--slot", "last_call", "--now", `${todayEt}T23:55:00Z`],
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
      expect(lastCall.exitCode).toBe(0);
      expect(ctx.webPushMock!.deliveries.length).toBe(0);
      const run = ctx.db.getScheduleRuns().find((r) => r.schedule_id === "last_call");
      expect(run?.status).toBe("skipped");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
