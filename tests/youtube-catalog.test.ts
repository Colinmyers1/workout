import { describe, expect, it } from "vitest";
import { SEED_CHANNELS, SEED_VIDEOS } from "../db/seed";
import { parseIsoDurationToSeconds } from "../lib/coaching-rules";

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
