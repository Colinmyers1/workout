import { defineTool } from "eve/tools";
import { z } from "zod";

const skillEnum = z.enum([
  "morning-strength",
  "morning-cardio",
  "mobility-recovery",
  "core-stability",
  "streak-saver",
]);

const bucketEnum = z.enum([
  "strength",
  "cardio",
  "mobility",
  "core",
  "streak_saver",
]);

const SKILL_TO_BUCKET: Record<z.infer<typeof skillEnum>, z.infer<typeof bucketEnum>> = {
  "morning-strength": "strength",
  "morning-cardio": "cardio",
  "mobility-recovery": "mobility",
  "core-stability": "core",
  "streak-saver": "streak_saver",
};

const BUCKET_TO_SKILL: Record<z.infer<typeof bucketEnum>, z.infer<typeof skillEnum>> = {
  strength: "morning-strength",
  cardio: "morning-cardio",
  mobility: "mobility-recovery",
  core: "core-stability",
  streak_saver: "streak-saver",
};

export default defineTool({
  description:
    "Create and persist a fresh PathFit workout session in Postgres selecting videos that respect the 21-day freshness window, and return the playable /s/<sessionId> URL.",
  inputSchema: z.object({
    modality: z
      .string()
      .optional()
      .describe("Optional coaching modality label or alias (e.g. strength, cardio, mobility, core, streak_saver)."),
    skill: skillEnum.optional().describe("Coaching skill name for this session."),
    bucket: bucketEnum.optional().describe("Video catalog bucket to pull main videos from."),
    difficultyTier: z
      .number()
      .int()
      .min(1)
      .max(3)
      .optional()
      .describe("Preferred difficulty tier (1=foundational, 2=intermediate, 3=challenging)."),
    targetDurationMin: z
      .number()
      .int()
      .min(5)
      .max(65)
      .optional()
      .describe("Target total session duration in minutes (default 10 for streak_saver, 25 otherwise)."),
    excludeDays: z
      .number()
      .int()
      .min(0)
      .max(90)
      .default(21)
      .describe("Freshness window excluding videos played in the last N days."),
    scheduledDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("Optional scheduled Eastern Time date (YYYY-MM-DD)."),
  }),
  async execute(input) {
    const [{ getDb }, schema, coachingRules, { getAppBaseUrl }, { createWorkoutSession }] =
      await Promise.all([
        import("../../db"),
        import("../../db/schema"),
        import("../../lib/coaching-rules"),
        import("../../lib/env"),
        import("../../lib/session-service"),
      ]);

    const normalizedModality = input.modality?.trim().toLowerCase() ?? "";
    const inferredBucket: z.infer<typeof bucketEnum> =
      input.bucket ??
      (input.skill ? SKILL_TO_BUCKET[input.skill] : undefined) ??
      (normalizedModality.includes("strength") || normalizedModality.includes("weight")
        ? "strength"
        : normalizedModality.includes("cardio") || normalizedModality.includes("hiit")
          ? "cardio"
          : normalizedModality.includes("mobility") || normalizedModality.includes("recovery")
            ? "mobility"
            : normalizedModality.includes("core")
              ? "core"
              : "streak_saver");

    const skillUsed = input.skill ?? BUCKET_TO_SKILL[inferredBucket];
    const targetDurationMin =
      input.targetDurationMin ?? (inferredBucket === "streak_saver" ? 10 : 25);

    const db = getDb();
    const allVideos = await db.select().from(schema.videos);

    const picked = coachingRules.selectFreshVideosForSession(allVideos, {
      bucket: inferredBucket,
      difficultyTier: input.difficultyTier,
      targetDurationSec: targetDurationMin * 60,
      excludeDays: input.excludeDays,
    });

    const session = await createWorkoutSession(db, {
      scheduledDate: input.scheduledDate,
      skillUsed,
      warmupVideoId: picked.warmup?.id ?? null,
      mainVideoIds: picked.main.map((v) => v.id),
      cooldownVideoId: picked.cooldown?.id ?? null,
      status: "pending",
    });

    const appBaseUrl = getAppBaseUrl();
    const serializeVideo = (
      v: typeof schema.videos.$inferSelect | null
    ) =>
      v
        ? {
            id: v.id,
            youtubeId: v.youtubeId,
            title: v.title,
            channelName: v.channelName,
            bucket: v.bucket,
            difficultyTier: v.difficultyTier,
            durationMin: Math.round(v.durationSec / 60),
          }
        : null;

    return {
      sessionId: session.id,
      url: `${appBaseUrl}/s/${session.id}`,
      scheduledDate: session.scheduledDate,
      skillUsed: session.skillUsed,
      bucket: inferredBucket,
      warmup: serializeVideo(session.warmupVideo),
      main: session.mainVideos.map((v) => serializeVideo(v)),
      cooldown: serializeVideo(session.cooldownVideo),
      totalDurationMin: Math.round(session.totalDurationSec / 60),
      usedFallbackForFreshness: picked.usedFallbackForFreshness,
    };
  },
});
