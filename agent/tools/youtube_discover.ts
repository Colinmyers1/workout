import { defineTool } from "eve/tools";
import { z } from "zod";

const bucketEnum = z.enum([
  "strength",
  "cardio",
  "mobility",
  "core",
  "streak_saver",
  "warmup",
  "cooldown",
]);

export default defineTool({
  description:
    "Refresh the YouTube workout catalog from enabled channels or search cached catalog videos respecting the 21-day freshness exclusion window.",
  inputSchema: z.object({
    action: z.enum(["refresh", "search_catalog"]),
    bucket: bucketEnum.optional().describe("Optional bucket filter for search_catalog."),
    difficultyTier: z
      .number()
      .int()
      .min(1)
      .max(3)
      .optional()
      .describe("Optional preferred difficulty tier (1=foundational, 2=intermediate, 3=challenging)."),
    excludeDays: z
      .number()
      .int()
      .min(0)
      .max(90)
      .default(21)
      .describe("Exclude videos played within the last N days when fresh alternatives exist."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(25)
      .default(10)
      .describe("Maximum number of videos to return from search_catalog."),
  }),
  async execute({ action, bucket, difficultyTier, excludeDays, limit }) {
    const [{ eq }, { getDb }, schema, { refreshYouTubeCatalog }] = await Promise.all([
      import("drizzle-orm"),
      import("../../db"),
      import("../../db/schema"),
      import("../../lib/youtube-catalog"),
    ]);

    const db = getDb();

    if (action === "refresh") {
      const result = await refreshYouTubeCatalog(db);
      return { action, ...result };
    }

    const rows = bucket
      ? await db.select().from(schema.videos).where(eq(schema.videos.bucket, bucket))
      : await db.select().from(schema.videos);

    const cutoffMs = Date.now() - excludeDays * 86_400_000;
    const freshRows = rows.filter((v) => {
      if (!v.lastPlayedAt) return true;
      return v.lastPlayedAt.getTime() < cutoffMs;
    });

    const usedFallbackForFreshness = freshRows.length === 0 && rows.length > 0;
    const pool = [...(freshRows.length > 0 ? freshRows : rows)];

    pool.sort((a, b) => {
      if (difficultyTier !== undefined) {
        const diffA = Math.abs(a.difficultyTier - difficultyTier);
        const diffB = Math.abs(b.difficultyTier - difficultyTier);
        if (diffA !== diffB) return diffA - diffB;
      }
      const playedA = a.lastPlayedAt?.getTime() ?? 0;
      const playedB = b.lastPlayedAt?.getTime() ?? 0;
      return playedA - playedB;
    });

    const selected = pool.slice(0, limit).map((v) => ({
      id: v.id,
      youtubeId: v.youtubeId,
      channelName: v.channelName,
      title: v.title,
      bucket: v.bucket,
      difficultyTier: v.difficultyTier,
      durationSec: v.durationSec,
      durationMin: Math.round(v.durationSec / 60),
      lastPlayedAt: v.lastPlayedAt ? v.lastPlayedAt.toISOString() : null,
    }));

    return {
      action,
      bucket: bucket ?? null,
      difficultyTier: difficultyTier ?? null,
      excludeDays,
      totalMatches: rows.length,
      freshMatches: freshRows.length,
      usedFallbackForFreshness,
      videos: selected,
    };
  },
});
