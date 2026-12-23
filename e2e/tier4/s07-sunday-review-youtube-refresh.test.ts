import path from "node:path";
import { describe, expect, it } from "vitest";
import webpush from "web-push";
import { runPathfitTick } from "../helpers/cli.js";
import { TEST_YOUTUBE_API_KEY, ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import { createWebPushMockServer, createYouTubeMockServer } from "../helpers/mocks.js";

describe("Tier 4 — Scenario 7: Sunday Weekly Review + YouTube Refresh", () => {
  it("refreshes healthy YouTube channel, skips failing channel, computes WHO/OKR/NEW-1-safe overload, saves review, and sends zero-PHI push", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-t4-s07-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    db.ensureAppState({
      weekly_intensity_mins: 130,
      weekly_strength_count: 2,
      current_streak: 5,
    });
    db.sqlite
      .prepare(
        `INSERT INTO objectives (id, title, start_date, target_date, status) VALUES ('obj-s07', 'Quarterly Conditioning', '2026-01-01', '2026-03-31', 'active')`,
      )
      .run();
    db.sqlite
      .prepare(
        `INSERT INTO key_results (id, objective_id, metric_type, label, baseline_value, current_value, target_value, unit, source) VALUES ('kr-s07', 'obj-s07', 'who_minutes', 'Weekly WHO mins', 60, 130, 150, 'mins', 'garmin')`,
      )
      .run();
    // Cross-exercise low RPE benchmarks -> must evaluate as maintain (NEW-1 regression guard)
    db.sqlite
      .prepare(
        `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES ('bm-s07-1', '2026-01-13', 'strength', 'Push-up', 180, 15, 5, 'player')`,
      )
      .run();
    db.sqlite
      .prepare(
        `INSERT INTO benchmarks (id, recorded_at, category, exercise_name, metric_value, reps, rpe, source) VALUES ('bm-s07-2', '2026-01-16', 'strength', 'Goblet Squat', 45, 10, 6, 'player')`,
      )
      .run();

    const yt = await createYouTubeMockServer(teardown);
    yt.state.channels = [
      {
        channelId: "UCWarmupTestChannel00001",
        title: "Warmup Coach",
        uploadsPlaylistId: "UUWarmup001",
        fault: "500",
        videos: [{ videoId: "badSunVid01", title: "Should Skip", durationIso: "PT8M" }],
      },
      {
        channelId: "UCStrengthTestChannel0003",
        title: "Strength Coach",
        uploadsPlaylistId: "UUStrength003",
        videos: [
          { videoId: "sunFreshSt1", title: "22 Min Sunday Strength", durationIso: "PT22M" },
        ],
      },
    ];

    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/s07");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-s07', ?, ?, ?, ?)`,
      )
      .run(device.endpoint, device.p256dh, device.auth, Date.now());

    try {
      const tick = await runPathfitTick(
        ["--slot", "sunday_review", "--now", "2026-01-18T23:00:00Z"], // Sun 18:00 EST
        {
          PATHFIT_DB_PATH: dbPath,
          YOUTUBE_API_BASE_URL: yt.baseUrl,
          YOUTUBE_API_KEY: TEST_YOUTUBE_API_KEY,
          PATHFIT_LLM_MODE: "none",
          PATHFIT_NOTIFIER: "webpush",
          VAPID_PUBLIC_KEY: vapid.publicKey,
          VAPID_PRIVATE_KEY: vapid.privateKey,
          VAPID_SUBJECT: "mailto:owner@example.com",
          NODE_EXTRA_CA_CERTS: pushMock.certPath,
        },
      );
      expect(tick.exitCode).toBe(0);

      // Healthy channel video upserted; failing channel skipped cleanly
      const ytIds = db.getVideos().map((v) => v.youtube_id);
      expect(ytIds).toContain("sunFreshSt1");
      expect(ytIds).not.toContain("badSunVid01");

      // Sunday review saved to chat_messages
      const msgs = db.getChatMessages("coach-default");
      expect(msgs.length).toBe(1);
      const summaryText = String(msgs[0].content);
      expect(summaryText).toContain("Sunday Weekly Review");
      expect(summaryText).toContain("130/150 min (B)");
      expect(summaryText).toContain("Quarterly Conditioning");
      expect(summaryText).toContain("maintain");

      // Zero-PHI sunday_review push delivered
      expect(pushMock.deliveries.length).toBe(1);
      expect(pushMock.deliveries[0].decryptedJson?.body).toBe(
        ZERO_PHI_COPY_TABLE.sunday_review.body,
      );
    } finally {
      await teardown.cleanupAll();
    }
  });
});
