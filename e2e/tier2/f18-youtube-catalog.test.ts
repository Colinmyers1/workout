import path from "node:path";
import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { TEST_YOUTUBE_API_KEY } from "../helpers/constants.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import { createYouTubeMockServer } from "../helpers/mocks.js";

describe("Tier 2 — F-18: YouTube Data API v3 Faults, Bounds & Key Hygiene", () => {
  it("stops scanning immediately on 403 quotaExceeded with sanitized error and zero API key leak (E-22)", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f18-quota-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const yt = await createYouTubeMockServer(teardown);
    yt.state.channels.push({
      channelId: "UCStrengthTestChannel0003",
      title: "Strength Coach",
      uploadsPlaylistId: "UUStrength003",
      videos: [{ videoId: "strV1000001", title: "Strength", durationIso: "PT15M" }],
    });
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
      expect(res.stdout).not.toContain(TEST_YOUTUBE_API_KEY);
      expect(res.stderr).not.toContain(TEST_YOUTUBE_API_KEY);
      // Stops on first quota error instead of continuing remaining channels
      const videoCalls = yt.requests.filter((r) => r.pathname.endsWith("/youtube/v3/videos"));
      expect(videoCalls.length).toBe(1);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("skips single channel 404/500 without aborting healthy channels", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f18-skip-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const yt = await createYouTubeMockServer(teardown);
    yt.state.channels = [
      {
        channelId: "UCWarmupTestChannel00001",
        title: "Warmup Coach",
        uploadsPlaylistId: "UUWarmup001",
        fault: "500",
        videos: [{ videoId: "badVid00001", title: "Should Fail", durationIso: "PT10M" }],
      },
      {
        channelId: "UCStrengthTestChannel0003",
        title: "Strength Coach",
        uploadsPlaylistId: "UUStrength003",
        videos: [{ videoId: "goodStr0001", title: "Valid 20m", durationIso: "PT20M" }],
      },
    ];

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
      expect(db.getVideos().some((v) => v.youtube_id === "goodStr0001")).toBe(true);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("rejects 302 redirect on YouTube API fetch (W-2)", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f18-redir-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const yt = await createYouTubeMockServer(teardown);
    yt.state.globalFault = "302_redirect";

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
      expect(res.stdout + res.stderr).not.toContain("evil.example.com");
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("excludes exact boundary durations 239s and 3901s while accepting 240s and 3900s", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f18-dur-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const yt = await createYouTubeMockServer(teardown);
    yt.state.channels = [
      {
        channelId: "UCWarmupTestChannel00001",
        title: "Warmup Coach",
        uploadsPlaylistId: "UUWarmup001",
        videos: [
          { videoId: "dur239s0001", title: "239s", durationIso: "PT3M59S" },
          { videoId: "dur240s0002", title: "240s", durationIso: "PT4M" },
          { videoId: "dur3900s003", title: "3900s", durationIso: "PT65M" },
          { videoId: "dur3901s004", title: "3901s", durationIso: "PT65M1S" },
        ],
      },
    ];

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
      const ids = db.getVideos().map((v) => v.youtube_id);
      expect(ids).not.toContain("dur239s0001");
      expect(ids).toContain("dur240s0002");
      expect(ids).toContain("dur3900s003");
      expect(ids).not.toContain("dur3901s004");
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("handles malformed JSON and oversized >1 MB YouTube responses without leaking API key", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f18-bad-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const yt = await createYouTubeMockServer(teardown);
    yt.state.globalFault = "malformed_json";

    try {
      const badJson = await runPathfitTick(
        ["--slot", "sunday_review", "--now", "2026-01-18T23:00:00Z"],
        {
          PATHFIT_DB_PATH: dbPath,
          YOUTUBE_API_BASE_URL: yt.baseUrl,
          YOUTUBE_API_KEY: TEST_YOUTUBE_API_KEY,
          PATHFIT_LLM_MODE: "none",
          PATHFIT_NOTIFIER: "none",
        },
      );
      expect(badJson.exitCode).toBe(0);
      expect(badJson.stdout + badJson.stderr).not.toContain(TEST_YOUTUBE_API_KEY);

      yt.state.globalFault = "oversized";
      const oversized = await runPathfitTick(
        ["--slot", "sunday_review", "--now", "2026-01-25T23:00:00Z"],
        {
          PATHFIT_DB_PATH: dbPath,
          YOUTUBE_API_BASE_URL: yt.baseUrl,
          YOUTUBE_API_KEY: TEST_YOUTUBE_API_KEY,
          PATHFIT_LLM_MODE: "none",
          PATHFIT_NOTIFIER: "none",
        },
      );
      expect(oversized.exitCode).toBe(0);
      expect(oversized.stdout + oversized.stderr).not.toContain(TEST_YOUTUBE_API_KEY);
    } finally {
      await teardown.cleanupAll();
    }
  });
});
