import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { PathFitDb } from "../db";
import { videos, youtubeChannels } from "../db/schema";
import { parseIsoDurationToSeconds, type VideoBucket } from "./coaching-rules";
import { getYouTubeApiBaseUrl } from "./env";
import { KEYCHAIN_SERVICES, readSecret } from "./keychain";
import {
  isSafeHttpUrl,
  isValidYouTubeChannelId,
  isValidYouTubeVideoId,
  readBoundedJson,
} from "./security";

const YOUTUBE_FETCH_TIMEOUT_MS = 10_000;
const MAX_YOUTUBE_RESPONSE_BYTES = 1_048_576; // 1 MB
const YOUTUBE_BATCH_SIZE = 50;

export interface YouTubeRefreshResult {
  status: "ok" | "skipped" | "error";
  reason?: string;
  added: number;
  updated: number;
  channelsScanned: number;
  failedChannels: number;
}

export interface YouTubeRefreshOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

const channelsListSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().optional(),
        contentDetails: z
          .object({
            relatedPlaylists: z
              .object({ uploads: z.string().optional() })
              .optional(),
          })
          .optional(),
      })
    )
    .optional(),
});

const playlistItemsSchema = z.object({
  items: z
    .array(
      z.object({
        contentDetails: z.object({ videoId: z.string().optional() }).optional(),
      })
    )
    .optional(),
});

const videosListSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().optional(),
        snippet: z.object({ title: z.string().optional() }).optional(),
        contentDetails: z
          .object({ duration: z.string().optional() })
          .optional(),
      })
    )
    .optional(),
});

const youtubeErrorSchema = z.object({
  error: z
    .object({
      errors: z.array(z.object({ reason: z.string().optional() })).optional(),
    })
    .optional(),
});

function classifyBucket(
  title: string,
  defaultBucket: VideoBucket
): VideoBucket {
  const lower = title.toLowerCase();
  if (
    lower.includes("warm up") ||
    lower.includes("warm-up") ||
    lower.includes("warmup")
  ) {
    return "warmup";
  }
  if (
    lower.includes("cool down") ||
    lower.includes("cool-down") ||
    lower.includes("cooldown")
  ) {
    return "cooldown";
  }
  if (
    lower.includes("mobility") ||
    lower.includes("stretch") ||
    lower.includes("flexibility") ||
    lower.includes("yoga")
  ) {
    return "mobility";
  }
  if (
    lower.includes("core") ||
    lower.includes(" abs") ||
    lower.includes("ab workout")
  ) {
    return "core";
  }
  if (
    lower.includes("no excuse") ||
    lower.includes("5 min") ||
    lower.includes("5 minute")
  ) {
    return "streak_saver";
  }
  if (
    lower.includes("hiit") ||
    lower.includes("cardio") ||
    lower.includes("step to the beat")
  ) {
    return "cardio";
  }
  if (
    lower.includes("strength") ||
    lower.includes("dumbbell") ||
    lower.includes("kettlebell") ||
    lower.includes("barbell")
  ) {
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

type FetchYouTubeResult =
  | { ok: true; data: unknown }
  | { ok: false; quotaExceeded: true; reason: string }
  | { ok: false; quotaExceeded: false; reason: string };

async function fetchYouTubeJson(
  url: URL,
  apiKey: string,
  fetchImpl: typeof fetch
): Promise<FetchYouTubeResult> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        "x-goog-api-key": apiKey,
        accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(YOUTUBE_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const isTimeout =
      err instanceof Error &&
      (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      quotaExceeded: false,
      reason: isTimeout ? "youtube_timeout" : "youtube_network_error",
    };
  }

  if (response.status === 403) {
    const body = await readBoundedJson(response, 65_536);
    if (body.ok) {
      const parsedErr = youtubeErrorSchema.safeParse(body.data);
      const reasons =
        parsedErr.success
          ? (parsedErr.data.error?.errors ?? []).map((e) => e.reason ?? "")
          : [];
      if (
        reasons.some(
          (r) =>
            r === "quotaExceeded" ||
            r === "dailyLimitExceeded" ||
            r === "rateLimitExceeded"
        )
      ) {
        return {
          ok: false,
          quotaExceeded: true,
          reason: "YouTube API quota exceeded",
        };
      }
    }
    return {
      ok: false,
      quotaExceeded: true,
      reason: "YouTube API request forbidden",
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      quotaExceeded: false,
      reason: `youtube_http_${response.status}`,
    };
  }

  const parsed = await readBoundedJson(response, MAX_YOUTUBE_RESPONSE_BYTES);
  if (!parsed.ok) {
    return {
      ok: false,
      quotaExceeded: false,
      reason: parsed.reason,
    };
  }
  return { ok: true, data: parsed.data };
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Refreshes whitelisted YouTube channels using plain fetch() against YouTube Data API v3.
 * Sends API key exclusively via `X-Goog-Api-Key` header (never `?key=` URL query param),
 * batches `channels.list`, enforces `redirect: "error"`, 10s timeout, byte cap, and Zod validation.
 */
export async function refreshYouTubeCatalog(
  db: PathFitDb,
  options?: YouTubeRefreshOptions
): Promise<YouTubeRefreshResult> {
  const apiKey =
    options?.apiKey?.trim() ||
    readSecret({
      envVar: "YOUTUBE_API_KEY",
      keychainService: KEYCHAIN_SERVICES.youtubeKey,
    });

  if (!apiKey) {
    return {
      status: "skipped",
      reason: "YOUTUBE_API_KEY not configured",
      added: 0,
      updated: 0,
      channelsScanned: 0,
      failedChannels: 0,
    };
  }

  const baseUrl = (options?.baseUrl?.trim() || getYouTubeApiBaseUrl()).replace(
    /\/+$/,
    ""
  );
  if (!isSafeHttpUrl(baseUrl)) {
    return {
      status: "error",
      reason: "Invalid YouTube API base URL",
      added: 0,
      updated: 0,
      channelsScanned: 0,
      failedChannels: 0,
    };
  }

  const fetchImpl = options?.fetchImpl ?? fetch;

  const channels = db
    .select()
    .from(youtubeChannels)
    .where(eq(youtubeChannels.enabled, true))
    .all()
    .filter((ch) => isValidYouTubeChannelId(ch.channelId));

  if (channels.length === 0) {
    return {
      status: "ok",
      added: 0,
      updated: 0,
      channelsScanned: 0,
      failedChannels: 0,
    };
  }

  let added = 0;
  let updated = 0;
  let channelsScanned = 0;
  let failedChannels = 0;

  // Batched channels.list lookup (up to 50 channel IDs per call).
  const uploadsByChannelId = new Map<string, string>();
  const failedBatchChannelIds = new Set<string>();
  for (const batch of chunkArray(channels, YOUTUBE_BATCH_SIZE)) {
    const channelsUrl = new URL("/youtube/v3/channels", baseUrl);
    channelsUrl.searchParams.set("part", "contentDetails");
    channelsUrl.searchParams.set("id", batch.map((c) => c.channelId).join(","));

    const batchRes = await fetchYouTubeJson(channelsUrl, apiKey, fetchImpl);
    if (!batchRes.ok) {
      if (batchRes.quotaExceeded) {
        return {
          status: "error",
          reason: batchRes.reason,
          added,
          updated,
          channelsScanned,
          failedChannels: failedChannels + batch.length,
        };
      }
      failedChannels += batch.length;
      for (const c of batch) {
        failedBatchChannelIds.add(c.id);
      }
      continue;
    }

    const parsed = channelsListSchema.safeParse(batchRes.data);
    if (!parsed.success) {
      failedChannels += batch.length;
      for (const c of batch) {
        failedBatchChannelIds.add(c.id);
      }
      continue;
    }
    for (const item of parsed.data.items ?? []) {
      const chId = item.id;
      const uploadsId = item.contentDetails?.relatedPlaylists?.uploads;
      if (chId && uploadsId) {
        uploadsByChannelId.set(chId, uploadsId);
      }
    }
  }

  for (const ch of channels) {
    if (failedBatchChannelIds.has(ch.id)) {
      continue;
    }
    const uploadsPlaylistId = uploadsByChannelId.get(ch.channelId);
    if (!uploadsPlaylistId) {
      failedChannels += 1;
      continue;
    }

    const playlistUrl = new URL("/youtube/v3/playlistItems", baseUrl);
    playlistUrl.searchParams.set("part", "contentDetails");
    playlistUrl.searchParams.set("playlistId", uploadsPlaylistId);
    playlistUrl.searchParams.set("maxResults", "10");

    const playlistRes = await fetchYouTubeJson(playlistUrl, apiKey, fetchImpl);
    if (!playlistRes.ok) {
      if (playlistRes.quotaExceeded) {
        return {
          status: "error",
          reason: playlistRes.reason,
          added,
          updated,
          channelsScanned,
          failedChannels: failedChannels + 1,
        };
      }
      failedChannels += 1;
      continue;
    }

    const parsedPlaylist = playlistItemsSchema.safeParse(playlistRes.data);
    if (!parsedPlaylist.success) {
      failedChannels += 1;
      continue;
    }

    const videoIds = Array.from(
      new Set(
        (parsedPlaylist.data.items ?? [])
          .map((item) => item.contentDetails?.videoId)
          .filter((id): id is string => Boolean(id && isValidYouTubeVideoId(id)))
      )
    );

    if (videoIds.length > 0) {
      let channelVideoFailed = false;
      for (const idBatch of chunkArray(videoIds, YOUTUBE_BATCH_SIZE)) {
        const videosUrl = new URL("/youtube/v3/videos", baseUrl);
        videosUrl.searchParams.set("part", "snippet,contentDetails");
        videosUrl.searchParams.set("id", idBatch.join(","));

        const detailsRes = await fetchYouTubeJson(videosUrl, apiKey, fetchImpl);
        if (!detailsRes.ok) {
          if (detailsRes.quotaExceeded) {
            return {
              status: "error",
              reason: detailsRes.reason,
              added,
              updated,
              channelsScanned,
              failedChannels: failedChannels + 1,
            };
          }
          channelVideoFailed = true;
          continue;
        }

        const parsedDetails = videosListSchema.safeParse(detailsRes.data);
        if (!parsedDetails.success) {
          channelVideoFailed = true;
          continue;
        }

        const validItems = (parsedDetails.data.items ?? []).flatMap((item) => {
          const ytId = item.id;
          const title = item.snippet?.title?.trim();
          const isoDuration = item.contentDetails?.duration ?? "";
          if (!ytId || !isValidYouTubeVideoId(ytId) || !title) {
            return [];
          }
          const durationSec = parseIsoDurationToSeconds(isoDuration);
          // Skip shorts (< 4 min) and marathons (> 65 min)
          if (durationSec < 240 || durationSec > 3900) {
            return [];
          }
          return [
            {
              ytId,
              title,
              bucket: classifyBucket(title, ch.defaultBucket),
              difficultyTier: classifyDifficultyTier(title, durationSec),
              durationSec,
            },
          ];
        });

        if (validItems.length === 0) {
          continue;
        }

        const existingRows = db
          .select({ id: videos.id, youtubeId: videos.youtubeId })
          .from(videos)
          .where(
            inArray(
              videos.youtubeId,
              validItems.map((v) => v.ytId)
            )
          )
          .all();
        const existingByYtId = new Map(
          existingRows.map((r) => [r.youtubeId, r.id])
        );

        db.transaction((tx) => {
          for (const v of validItems) {
            const existingId = existingByYtId.get(v.ytId);
            if (existingId) {
              tx.update(videos)
                .set({
                  title: v.title,
                  bucket: v.bucket,
                  difficultyTier: v.difficultyTier,
                  durationSec: v.durationSec,
                })
                .where(eq(videos.id, existingId))
                .run();
              updated += 1;
            } else {
              const inserted = tx
                .insert(videos)
                .values({
                  id: `vid-yt-${v.ytId}`,
                  youtubeId: v.ytId,
                  channelName: ch.channelName,
                  title: v.title,
                  bucket: v.bucket,
                  difficultyTier: v.difficultyTier,
                  durationSec: v.durationSec,
                })
                .onConflictDoNothing({ target: videos.youtubeId })
                .returning({ id: videos.id })
                .all();
              if (inserted.length > 0) {
                added += 1;
              }
            }
          }
        });
      }

      if (channelVideoFailed) {
        failedChannels += 1;
        continue;
      }
    }

    db.update(youtubeChannels)
      .set({ lastRefreshedAt: new Date() })
      .where(eq(youtubeChannels.id, ch.id))
      .run();
    channelsScanned += 1;
  }

  return {
    status: "ok",
    added,
    updated,
    channelsScanned,
    failedChannels,
  };
}
