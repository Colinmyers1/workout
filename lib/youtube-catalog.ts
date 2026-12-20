import { eq } from "drizzle-orm";
import type { PathFitDb } from "../db";
import { videos, youtubeChannels } from "../db/schema";
import { parseIsoDurationToSeconds, type VideoBucket } from "./coaching-rules";
import {
  isValidYouTubeChannelId,
  isValidYouTubeVideoId,
} from "./security";

export interface YouTubeRefreshResult {
  status: "ok" | "skipped" | "error";
  reason?: string;
  added: number;
  updated: number;
  channelsScanned: number;
}

function classifyBucket(
  title: string,
  defaultBucket: VideoBucket
): VideoBucket {
  const lower = title.toLowerCase();
  if (lower.includes("warm up") || lower.includes("warm-up") || lower.includes("warmup")) {
    return "warmup";
  }
  if (lower.includes("cool down") || lower.includes("cool-down") || lower.includes("cooldown")) {
    return "cooldown";
  }
  if (lower.includes("mobility") || lower.includes("stretch") || lower.includes("flexibility") || lower.includes("yoga")) {
    return "mobility";
  }
  if (lower.includes("core") || lower.includes(" abs") || lower.includes("ab workout")) {
    return "core";
  }
  if (lower.includes("no excuse") || lower.includes("5 min") || lower.includes("5 minute")) {
    return "streak_saver";
  }
  if (lower.includes("hiit") || lower.includes("cardio") || lower.includes("step to the beat")) {
    return "cardio";
  }
  if (lower.includes("strength") || lower.includes("dumbbell") || lower.includes("kettlebell") || lower.includes("barbell")) {
    return "strength";
  }
  return defaultBucket;
}

function classifyDifficultyTier(title: string, durationSec: number): number {
  const lower = title.toLowerCase();
  if (
    lower.includes("advanced") ||
    lower.includes("intense") ||
    lower.includes("hardcore") ||
    lower.includes("brutal") ||
    durationSec >= 2100
  ) {
    return 3;
  }
  if (
    lower.includes("beginner") ||
    lower.includes("low impact") ||
    lower.includes("easy") ||
    durationSec <= 720
  ) {
    return 1;
  }
  return 2;
}

export async function refreshYouTubeCatalog(
  db: PathFitDb
): Promise<YouTubeRefreshResult> {
  const apiKey = process.env.YOUTUBE_API_KEY?.trim();
  if (!apiKey) {
    return {
      status: "skipped",
      reason: "YOUTUBE_API_KEY not configured",
      added: 0,
      updated: 0,
      channelsScanned: 0,
    };
  }

  const channels = await db
    .select()
    .from(youtubeChannels)
    .where(eq(youtubeChannels.enabled, true));

  if (channels.length === 0) {
    return {
      status: "ok",
      added: 0,
      updated: 0,
      channelsScanned: 0,
    };
  }

  const { google } = await import("googleapis");
  const youtube = google.youtube({ version: "v3", auth: apiKey });

  let added = 0;
  let updated = 0;
  let channelsScanned = 0;

  for (const ch of channels) {
    if (!isValidYouTubeChannelId(ch.channelId)) {
      continue;
    }
    try {
      const channelRes = await youtube.channels.list({
        part: ["contentDetails"],
        id: [ch.channelId],
      });
      const uploadsPlaylistId =
        channelRes.data.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
      if (!uploadsPlaylistId) {
        continue;
      }

      const playlistRes = await youtube.playlistItems.list({
        part: ["contentDetails", "snippet"],
        playlistId: uploadsPlaylistId,
        maxResults: 10,
      });

      const videoIds = (playlistRes.data.items ?? [])
        .map((item) => item.contentDetails?.videoId)
        .filter((id): id is string => Boolean(id && isValidYouTubeVideoId(id)));

      if (videoIds.length > 0) {
        const detailsRes = await youtube.videos.list({
          part: ["snippet", "contentDetails"],
          id: videoIds,
        });

        for (const item of detailsRes.data.items ?? []) {
          const ytId = item.id;
          const title = item.snippet?.title?.trim();
          const isoDuration = item.contentDetails?.duration ?? "";
          if (!ytId || !isValidYouTubeVideoId(ytId) || !title) continue;

          const durationSec = parseIsoDurationToSeconds(isoDuration);
          // Skip shorts (< 4 min) and marathons (> 65 min)
          if (durationSec < 240 || durationSec > 3900) continue;

          const bucket = classifyBucket(title, ch.defaultBucket);
          const difficultyTier = classifyDifficultyTier(title, durationSec);

          const existing = await db
            .select({ id: videos.id })
            .from(videos)
            .where(eq(videos.youtubeId, ytId))
            .limit(1);

          if (existing[0]) {
            await db
              .update(videos)
              .set({ title, bucket, difficultyTier, durationSec })
              .where(eq(videos.id, existing[0].id));
            updated += 1;
          } else {
            await db
              .insert(videos)
              .values({
                id: `vid-yt-${ytId}`,
                youtubeId: ytId,
                channelName: ch.channelName,
                title,
                bucket,
                difficultyTier,
                durationSec,
              })
              .onConflictDoNothing({ target: videos.youtubeId });
            added += 1;
          }
        }
      }

      await db
        .update(youtubeChannels)
        .set({ lastRefreshedAt: new Date() })
        .where(eq(youtubeChannels.id, ch.id));
      channelsScanned += 1;
    } catch {
      // Continue scanning remaining channels even if one channel fails transiently
      continue;
    }
  }

  return {
    status: "ok",
    added,
    updated,
    channelsScanned,
  };
}
