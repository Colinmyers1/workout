import path from "node:path";
import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { TEST_YOUTUBE_API_KEY, ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import { createIsolatedApp } from "../helpers/fixtures.js";
import { createYouTubeMockServer } from "../helpers/mocks.js";

describe("Tier 3 — YouTube Exclusion/Quota, Web Push 410/201 & Ollama Offline Fallbacks", () => {
  it("Pair 14: Disabling a YouTube channel via PATCH /api/state excludes its videos from POST /api/sessions", async () => {
    const ctx = await createIsolatedApp();
    try {
      // Add an alternative enabled strength channel and video
      const addCh = await ctx.client.patchJson("/api/state", {
        addChannel: {
          channelId: "UCAltStrengthChan000001",
          channelName: "Alt Strength Coach",
          defaultBucket: "strength",
        },
      });
      expect(addCh.status).toBe(200);

      ctx.db.sqlite
        .prepare(
          `INSERT INTO videos (id, youtube_id, channel_name, title, bucket, difficulty_tier, duration_sec) VALUES ('vid-str-alt', 'altStrVid01', 'Alt Strength Coach', '20 Min Alt Kettlebell Strength', 'strength', 1, 1200)`,
        )
        .run();

      // Disable the seeded Strength Coach channel
      const toggle = await ctx.client.patchJson("/api/state", {
        toggleChannel: { id: "ch-strength", enabled: false },
      });
      expect(toggle.status).toBe(200);

      const created = await ctx.client.postJson("/api/sessions", {
        skillUsed: "morning-strength",
        bucket: "strength",
        targetDurationMin: 25,
      });
      expect(created.status).toBe(201);
      const mainVideos = created.json<{
        session: { mainVideos: Array<{ id: string; channelName: string }> };
      }>().session.mainVideos;

      expect(mainVideos.length).toBeGreaterThanOrEqual(1);
      expect(mainVideos.every((v) => v.channelName !== "Strength Coach")).toBe(true);
      expect(mainVideos.some((v) => v.id === "vid-str-alt")).toBe(true);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 15: YouTube quotaExceeded during sunday_review records sanitized error without key leak and still completes review", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-t3-p15-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const yt = await createYouTubeMockServer(teardown);
    yt.state.quotaExceededOnVideos = true;

    try {
      const res = await runPathfitTick(
        ["--slot", "sunday_review", "--now", "2026-01-18T23:00:00Z"],
        {
          PATHFIT_DB_PATH: dbPath,
          YOUTUBE_API_BASE_URL: yt.baseUrl,
          YOUTUBE_API_KEY: TEST_YOUTUBE_API_KEY,
          PATHFIT_LLM_MODE: "none",
          PATHFIT_NOTIFIER: "none",
        },
      );
      expect(res.exitCode).toBe(0);
      expect(res.stdout + res.stderr).not.toContain(TEST_YOUTUBE_API_KEY);

      const run = db.getScheduleRuns().find((r) => r.schedule_id === "sunday_review");
      expect(run?.status).toBe("completed");

      const notes = db.getChatMessages("coach-default");
      expect(notes.length).toBe(1);
      expect(String(notes[0].content)).toContain("Sunday Weekly Review");
      expect(String(notes[0].content).toLowerCase()).toContain("quota exceeded");
      expect(String(notes[0].content)).not.toContain(TEST_YOUTUBE_API_KEY);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("Pair 16: Web Push 410 prunes retired endpoint while 201 delivers encrypted zero-PHI payload to second device", async () => {
    const ctx = await createIsolatedApp({ withWebPushMock: true });
    try {
      const d1 = ctx.webPushMock!.createDeviceSubscription("/push/retired-1");
      const d2 = ctx.webPushMock!.createDeviceSubscription("/push/active-2");
      ctx.webPushMock!.setStatusForPath("/push/retired-1", 410);
      ctx.webPushMock!.setStatusForPath("/push/active-2", 201);

      await ctx.client.postJson("/api/push/subscribe", {
        endpoint: d1.endpoint,
        keys: { p256dh: d1.p256dh, auth: d1.auth },
      });
      await ctx.client.postJson("/api/push/subscribe", {
        endpoint: d2.endpoint,
        keys: { p256dh: d2.p256dh, auth: d2.auth },
      });
      expect(ctx.db.getPushSubscriptions().length).toBe(2);

      const tick = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"],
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

      const remaining = ctx.db.getPushSubscriptions();
      expect(remaining.length).toBe(1);
      expect(remaining[0].endpoint).toBe(d2.endpoint);

      const deliveredToD2 = ctx.webPushMock!.deliveries.find((d) => d.pathname === "/push/active-2");
      expect(deliveredToD2?.statusSent).toBe(201);
      expect(deliveredToD2?.decryptedJson?.body).toBe(ZERO_PHI_COPY_TABLE.morning_ready.body);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("Pair 17: Ollama offline (ECONNREFUSED) triggers deterministic fallback in both /api/chat and morning_dispatch", async () => {
    const ctx = await createIsolatedApp({ withOllamaMock: true });
    try {
      const deadOllamaUrl = ctx.ollamaMock!.baseUrl;
      await ctx.ollamaMock!.close();

      const chatRes = await ctx.client.postJson("/api/chat", {
        message: "How should I approach today's workout?",
      });
      expect(chatRes.status).toBe(200);
      const chatData = chatRes.json<{ assistantMessage: { content: string } }>();
      expect(chatData.assistantMessage.content.length).toBeGreaterThan(10);

      const tickRes = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"],
        {
          PATHFIT_DB_PATH: ctx.dbPath,
          PATHFIT_LLM_MODE: "ollama",
          OLLAMA_BASE_URL: deadOllamaUrl,
          PATHFIT_NOTIFIER: "none",
        },
      );
      expect(tickRes.exitCode).toBe(0);
      expect(ctx.db.getSessions().length).toBe(1);
      expect(
        ctx.db.getScheduleRuns().some((r) => r.schedule_id === "morning_dispatch" && r.status === "completed"),
      ).toBe(true);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
