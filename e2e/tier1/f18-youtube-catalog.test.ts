import path from "node:path";
import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { TEST_YOUTUBE_API_KEY } from "../helpers/constants.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import { createYouTubeMockServer } from "../helpers/mocks.js";

describe("Tier 1 — F-18: Plain-fetch YouTube Data API v3 Refresh", () => {
  it("batches channels.list in a single request and uses X-Goog-Api-Key header", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f18-batch-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const yt = await createYouTubeMockServer(teardown);
    yt.state.channels.push({
      channelId: "UCStrengthTestChannel0003",
      title: "Strength Coach",
      uploadsPlaylistId: "UUStrength003",
      videos: [
        { videoId: "strFresh001", title: "18 Min Strength", durationIso: "PT18M" },
      ],
    });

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

      const channelCalls = yt.requests.filter((r) => r.pathname.endsWith("/youtube/v3/channels"));
      expect(channelCalls.length).toBe(1);
      for (const req of yt.requests) {
        expect(req.headers["x-goog-api-key"]).toBe(TEST_YOUTUBE_API_KEY);
        expect(req.query.key).toBeUndefined();
      }
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("filters videos to 240s..3900s duration window and upserts valid new videos", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f18-filter-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const yt = await createYouTubeMockServer(teardown);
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
      const ytIds = db.getVideos().map((v) => v.youtube_id);
      expect(ytIds).toContain("ytNewVid001"); // 600s valid
      expect(ytIds).not.toContain("ytShort0002"); // 239s excluded
      expect(ytIds).not.toContain("ytTooLong03"); // 3901s excluded
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("updates youtube_channels.last_refreshed_at after refresh", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f18-ts-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const yt = await createYouTubeMockServer(teardown);
    try {
      await runPathfitTick(
        ["--slot", "sunday_review", "--now", "2026-01-18T23:00:00Z"],
        {
          PATHFIT_DB_PATH: dbPath,
          YOUTUBE_API_BASE_URL: yt.baseUrl,
          YOUTUBE_API_KEY: TEST_YOUTUBE_API_KEY,
          PATHFIT_LLM_MODE: "none",
          PATHFIT_NOTIFIER: "none",
        },
      );
      const warmupCh = db.getChannels().find((c) => c.channel_id === "UCWarmupTestChannel00001");
      expect(warmupCh?.last_refreshed_at).not.toBeNull();
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("skips refresh cleanly when YOUTUBE_API_KEY is unconfigured", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f18-nokey-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    try {
      const res = await runPathfitTick(
        ["--slot", "sunday_review", "--now", "2026-01-18T23:00:00Z"],
        {
          PATHFIT_DB_PATH: dbPath,
          YOUTUBE_API_KEY: undefined,
          PATHFIT_LLM_MODE: "none",
          PATHFIT_NOTIFIER: "none",
        },
      );
      expect(res.exitCode).toBe(0);
      expect(db.getScheduleRuns()[0]?.status).toBe("completed");
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("continues operating offline using seeded catalog videos when no YouTube API key exists", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f18-offline-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    try {
      const tick = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-19T11:45:00Z"],
        {
          PATHFIT_DB_PATH: dbPath,
          YOUTUBE_API_KEY: undefined,
          PATHFIT_LLM_MODE: "none",
          PATHFIT_NOTIFIER: "none",
        },
      );
      expect(tick.exitCode).toBe(0);
      expect(db.getSessions().length).toBe(1);
    } finally {
      await teardown.cleanupAll();
    }
  });
});
