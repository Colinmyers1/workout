import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initDatabaseSchema, type PathFitDb } from "../db";
import * as schema from "../db/schema";
import { SEED_CHANNELS, SEED_VIDEOS } from "../db/seed";
import { parseIsoDurationToSeconds } from "../lib/coaching-rules";
import { refreshYouTubeCatalog } from "../lib/youtube-catalog";

const ALL_BUCKETS = [
  "warmup",
  "cooldown",
  "strength",
  "cardio",
  "mobility",
  "core",
  "streak_saver",
] as const;

describe("Seeded YouTube catalog", () => {
  it("contains 6 unique enabled whitelisted creators", () => {
    expect(SEED_CHANNELS).toHaveLength(6);

    const ids = new Set(SEED_CHANNELS.map((c) => c.id));
    const channelIds = new Set(SEED_CHANNELS.map((c) => c.channelId));
    expect(ids.size).toBe(6);
    expect(channelIds.size).toBe(6);

    for (const ch of SEED_CHANNELS) {
      expect(ch.channelId.startsWith("UC")).toBe(true);
      expect(ch.channelName.trim().length).toBeGreaterThan(0);
      expect(ch.enabled).toBe(true);
      expect(ALL_BUCKETS).toContain(ch.defaultBucket);
    }
  });

  it("covers all 7 buckets with unique youtubeIds, positive durations, and tiers 1-3", () => {
    const channelNames = new Set(SEED_CHANNELS.map((c) => c.channelName));
    const videoIds = new Set(SEED_VIDEOS.map((v) => v.id));
    const youtubeIds = new Set(SEED_VIDEOS.map((v) => v.youtubeId));

    expect(SEED_VIDEOS.length).toBeGreaterThanOrEqual(21);
    expect(videoIds.size).toBe(SEED_VIDEOS.length);
    expect(youtubeIds.size).toBe(SEED_VIDEOS.length);

    const bucketsCovered = new Set(SEED_VIDEOS.map((v) => v.bucket));
    for (const bucket of ALL_BUCKETS) {
      expect(bucketsCovered.has(bucket)).toBe(true);
    }

    for (const vid of SEED_VIDEOS) {
      expect(vid.title.trim().length).toBeGreaterThan(0);
      expect(channelNames.has(vid.channelName)).toBe(true);
      expect(vid.durationSec).toBeGreaterThan(0);
      expect([1, 2, 3]).toContain(vid.difficultyTier);
    }

    for (const mainBucket of ["strength", "cardio"] as const) {
      const tiers = new Set(
        SEED_VIDEOS.filter((v) => v.bucket === mainBucket).map(
          (v) => v.difficultyTier
        )
      );
      expect(tiers).toEqual(new Set([1, 2, 3]));
    }
  });
});

describe("parseIsoDurationToSeconds", () => {
  it("parses valid ISO-8601 YouTube durations", () => {
    expect(parseIsoDurationToSeconds("PT10M")).toBe(600);
    expect(parseIsoDurationToSeconds("PT1H2M30S")).toBe(3750);
    expect(parseIsoDurationToSeconds("PT45S")).toBe(45);
    expect(parseIsoDurationToSeconds("P1DT2H3M4S")).toBe(93784);
    expect(parseIsoDurationToSeconds(" pt5m15s ")).toBe(315);
  });

  it("returns 0 for invalid or unsupported duration strings", () => {
    expect(parseIsoDurationToSeconds("")).toBe(0);
    expect(parseIsoDurationToSeconds("invalid")).toBe(0);
    expect(parseIsoDurationToSeconds("10:00")).toBe(0);
    expect(parseIsoDurationToSeconds("PT-5M")).toBe(0);
  });
});

describe("refreshYouTubeCatalog (plain fetch, no googleapis)", () => {
  let sqlite: Database.Database;
  let db: PathFitDb;

  const ch1 = "UC1111111111111111111111";
  const ch2 = "UC2222222222222222222222";
  const ch3 = "UC3333333333333333333333";

  beforeEach(() => {
    sqlite = new Database(":memory:");
    initDatabaseSchema(sqlite);
    db = drizzle(sqlite, { schema });
    db.insert(schema.youtubeChannels)
      .values([
        { id: "ch-1", channelId: ch1, channelName: "Creator One", defaultBucket: "strength", enabled: true },
        { id: "ch-2", channelId: ch2, channelName: "Creator Two", defaultBucket: "cardio", enabled: true },
        { id: "ch-3", channelId: ch3, channelName: "Creator Three", defaultBucket: "mobility", enabled: true },
      ])
      .run();
  });

  afterEach(() => {
    sqlite.close();
  });

  it("skips cleanly when YOUTUBE_API_KEY is missing", async () => {
    const prev = process.env.YOUTUBE_API_KEY;
    delete process.env.YOUTUBE_API_KEY;
    try {
      const res = await refreshYouTubeCatalog(db);
      expect(res.status).toBe("skipped");
      expect(res.channelsScanned).toBe(0);
    } finally {
      if (prev !== undefined) process.env.YOUTUBE_API_KEY = prev;
    }
  });

  it("sends X-Goog-Api-Key header (never ?key=), batches channels.list, uses redirect:error, filters 240..3900s, and skips per-channel 404/500", async () => {
    let channelListCalls = 0;
    const seenUrls: string[] = [];
    const seenHeaders: Array<string | null> = [];
    const seenRedirects: Array<RequestRedirect | undefined> = [];

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = input instanceof URL ? input.toString() : String(input);
      seenUrls.push(urlStr);
      seenHeaders.push(new Headers(init?.headers).get("x-goog-api-key"));
      seenRedirects.push(init?.redirect);

      if (urlStr.includes("/youtube/v3/channels")) {
        channelListCalls += 1;
        return new Response(
          JSON.stringify({
            items: [
              { id: ch1, contentDetails: { relatedPlaylists: { uploads: "UU1" } } },
              { id: ch2, contentDetails: { relatedPlaylists: { uploads: "UU2" } } },
              { id: ch3, contentDetails: { relatedPlaylists: { uploads: "UU3" } } },
            ],
          }),
          { status: 200 }
        );
      }

      if (urlStr.includes("playlistId=UU1")) {
        return new Response(
          JSON.stringify({
            items: [
              { contentDetails: { videoId: "validVid001" } },
              { contentDetails: { videoId: "shortVid002" } },
              { contentDetails: { videoId: "longVid0003" } },
            ],
          }),
          { status: 200 }
        );
      }

      if (urlStr.includes("playlistId=UU2")) {
        return new Response("not found", { status: 404 });
      }

      if (urlStr.includes("playlistId=UU3")) {
        return new Response("server boom", { status: 500 });
      }

      if (urlStr.includes("/youtube/v3/videos")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "validVid001",
                snippet: { title: "20 Min Dumbbell Strength" },
                contentDetails: { duration: "PT20M" },
              },
              {
                id: "shortVid002",
                snippet: { title: "Short clip" },
                contentDetails: { duration: "PT3M59S" }, // 239s < 240s
              },
              {
                id: "longVid0003",
                snippet: { title: "Marathon" },
                contentDetails: { duration: "PT65M1S" }, // 3901s > 3900s
              },
            ],
          }),
          { status: 200 }
        );
      }

      return new Response("unexpected", { status: 400 });
    }) as unknown as typeof fetch;

    const res = await refreshYouTubeCatalog(db, {
      apiKey: "yt-secret-key-xyz",
      baseUrl: "http://127.0.0.1:4567",
      fetchImpl: mockFetch,
    });

    expect(channelListCalls).toBe(1);
    expect(seenUrls.every((u) => !u.includes("key="))).toBe(true);
    expect(seenHeaders.every((h) => h === "yt-secret-key-xyz")).toBe(true);
    expect(seenRedirects.every((r) => r === "error")).toBe(true);

    expect(res.status).toBe("ok");
    expect(res.added).toBe(1);
    expect(res.updated).toBe(0);
    expect(res.channelsScanned).toBe(1);
    expect(res.failedChannels).toBe(2);

    const rows = db.select().from(schema.videos).all();
    expect(rows.map((r) => r.youtubeId)).toEqual(["validVid001"]);
  });

  it("stops immediately on 403 quotaExceeded without scanning remaining channels", async () => {
    let playlistCalls = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const urlStr = String(input);
      if (urlStr.includes("/youtube/v3/channels")) {
        return new Response(
          JSON.stringify({
            items: [
              { id: ch1, contentDetails: { relatedPlaylists: { uploads: "UU1" } } },
              { id: ch2, contentDetails: { relatedPlaylists: { uploads: "UU2" } } },
            ],
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes("/youtube/v3/playlistItems")) {
        playlistCalls += 1;
        return new Response(
          JSON.stringify({
            error: { errors: [{ reason: "quotaExceeded" }] },
          }),
          { status: 403 }
        );
      }
      return new Response("unexpected", { status: 400 });
    }) as unknown as typeof fetch;

    const res = await refreshYouTubeCatalog(db, {
      apiKey: "yt-key",
      fetchImpl: mockFetch,
    });

    expect(res.status).toBe("error");
    expect(res.reason).toBe("YouTube API quota exceeded");
    expect(playlistCalls).toBe(1);
  });

  it("handles oversized and malformed JSON responses safely", async () => {
    const mockHuge = vi.fn(async () => new Response("x".repeat(1_048_580), { status: 200 })) as unknown as typeof fetch;
    const resHuge = await refreshYouTubeCatalog(db, {
      apiKey: "yt-key",
      fetchImpl: mockHuge,
    });
    expect(resHuge.status).toBe("ok");
    expect(resHuge.failedChannels).toBe(3);

    const mockBadJson = vi.fn(async () => new Response("{not-json", { status: 200 })) as unknown as typeof fetch;
    const resBad = await refreshYouTubeCatalog(db, {
      apiKey: "yt-key",
      fetchImpl: mockBadJson,
    });
    expect(resBad.status).toBe("ok");
    expect(resBad.failedChannels).toBe(3);
  });
});
