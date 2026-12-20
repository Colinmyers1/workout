import { z } from "zod";
import { getDb } from "../../../../../../db";
import { videos } from "../../../../../../db/schema";
import {
  getEasternDateString,
  selectFreshVideosForSession,
} from "../../../../../../lib/coaching-rules";
import { getAppBaseUrl } from "../../../../../../lib/env";
import { readJsonBodyWithLimit } from "../../../../../../lib/security";
import { createWorkoutSession } from "../../../../../../lib/session-service";
import { serializeSession } from "@/lib/dashboard-loader";
import { createDemoSession } from "@/lib/demo-store";
import { skillToBucket } from "@/lib/format";
import {
  isDemoFallbackAllowed,
  logServerError,
  noStoreJson,
  requireOwnerMutation,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 32 * 1024;

const createSessionSchema = z.object({
  skillUsed: z.string().min(1).max(80).default("morning-strength"),
  scheduledDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  bucket: z
    .enum([
      "strength",
      "cardio",
      "mobility",
      "core",
      "streak_saver",
      "warmup",
      "cooldown",
    ])
    .optional(),
  difficultyTier: z.number().int().min(1).max(3).optional(),
  targetDurationMin: z.number().int().min(5).max(90).optional(),
  warmupVideoId: z.string().max(120).nullable().optional(),
  mainVideoIds: z.array(z.string().min(1).max(120)).max(10).optional(),
  cooldownVideoId: z.string().max(120).nullable().optional(),
});

export async function POST(request: Request) {
  const auth = await requireOwnerMutation(request);
  if (!auth.authorized) {
    return auth.response;
  }

  const bodyResult = await readJsonBodyWithLimit(request, MAX_BODY_BYTES);
  if (!bodyResult.ok) {
    return noStoreJson(
      { error: bodyResult.error },
      { status: bodyResult.status }
    );
  }

  const parsed = createSessionSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return noStoreJson({ error: "Invalid session payload" }, { status: 400 });
  }

  const input = parsed.data;
  const scheduledDate = input.scheduledDate ?? getEasternDateString();
  const baseUrl = getAppBaseUrl();

  if (isDemoFallbackAllowed()) {
    const session = createDemoSession({
      ...input,
      scheduledDate,
    });
    return noStoreJson(
      {
        session,
        sessionId: session.id,
        url: `${baseUrl}/s/${session.id}`,
      },
      { status: 201 }
    );
  }

  try {
    const db = getDb();
    let warmupVideoId = input.warmupVideoId ?? null;
    let mainVideoIds = input.mainVideoIds ?? [];
    let cooldownVideoId = input.cooldownVideoId ?? null;

    if (mainVideoIds.length === 0) {
      const catalog = await db.select().from(videos);
      const bucket = input.bucket ?? skillToBucket(input.skillUsed);
      const targetDurationSec =
        (input.targetDurationMin ?? (bucket === "streak_saver" ? 10 : 25)) * 60;
      const selected = selectFreshVideosForSession(catalog, {
        bucket,
        difficultyTier: input.difficultyTier ?? 1,
        targetDurationSec,
      });
      warmupVideoId = selected.warmup?.id ?? null;
      mainVideoIds = selected.main.map((v) => v.id);
      cooldownVideoId = selected.cooldown?.id ?? null;
    }

    const created = await createWorkoutSession(db, {
      scheduledDate,
      skillUsed: input.skillUsed,
      warmupVideoId,
      mainVideoIds,
      cooldownVideoId,
    });
    const session = serializeSession(created);

    return noStoreJson(
      {
        session,
        sessionId: session.id,
        url: `${baseUrl}/s/${session.id}`,
      },
      { status: 201 }
    );
  } catch (err) {
    logServerError("POST /api/sessions", err);
    return noStoreJson({ error: "Failed to create session" }, { status: 500 });
  }
}
