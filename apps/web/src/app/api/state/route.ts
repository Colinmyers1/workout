import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { ensureAppStateRow, getDb } from "../../../../../../db";
import { appState, youtubeChannels } from "../../../../../../db/schema";
import { getEasternDateString } from "../../../../../../lib/coaching-rules";
import {
  isValidYouTubeChannelId,
  readJsonBodyWithLimit,
} from "../../../../../../lib/security";
import {
  deferToEvening,
  logManualActivity,
  markRestDay,
} from "../../../../../../lib/session-service";
import { loadSerializedDashboard } from "@/lib/dashboard-loader";
import { patchDemoState } from "@/lib/demo-store";
import {
  isDemoFallbackAllowed,
  logServerError,
  noStoreJson,
  requireOwnerMutation,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 32 * 1024;

const bucketSchema = z.enum([
  "strength",
  "cardio",
  "mobility",
  "core",
  "streak_saver",
  "warmup",
  "cooldown",
]);

const patchStateSchema = z.object({
  rampModeEnabled: z.boolean().optional(),
  markRestDay: z
    .union([z.boolean(), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)])
    .optional(),
  deferToEvening: z
    .union([z.boolean(), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)])
    .optional(),
  logManualActivity: z
    .object({
      category: z.enum(["strength", "cardio", "mobility", "other"]),
      durationMin: z.number().positive().max(480).optional(),
      durationSec: z.number().int().positive().max(28800).optional(),
      rpe: z.number().int().min(1).max(10).nullable().optional(),
      trainerNote: z.string().max(1000).nullable().optional(),
      localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    })
    .optional(),
  toggleChannel: z
    .object({
      id: z.string().min(1).max(120),
      enabled: z.boolean(),
    })
    .optional(),
  addChannel: z
    .object({
      channelId: z
        .string()
        .trim()
        .refine(isValidYouTubeChannelId, "Invalid YouTube channel ID"),
      channelName: z.string().trim().min(2).max(120),
      defaultBucket: bucketSchema,
    })
    .optional(),
});

export async function PATCH(request: Request) {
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

  const parsed = patchStateSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return noStoreJson({ error: "Invalid state update" }, { status: 400 });
  }

  const input = parsed.data;
  const normalizedManual = input.logManualActivity
    ? {
        category: input.logManualActivity.category,
        durationSec:
          input.logManualActivity.durationSec ??
          Math.round((input.logManualActivity.durationMin ?? 20) * 60),
        rpe: input.logManualActivity.rpe ?? null,
        trainerNote: input.logManualActivity.trainerNote?.trim() || null,
        localDate: input.logManualActivity.localDate,
      }
    : undefined;

  if (isDemoFallbackAllowed()) {
    const dashboard = patchDemoState({
      ...input,
      logManualActivity: normalizedManual,
    });
    return noStoreJson(dashboard);
  }

  try {
    const db = getDb();
    await ensureAppStateRow(db);
    const todayEt = getEasternDateString();

    if (typeof input.rampModeEnabled === "boolean") {
      await db
        .update(appState)
        .set({ rampModeEnabled: input.rampModeEnabled })
        .where(eq(appState.id, 1));
    }

    if (input.markRestDay !== undefined) {
      if (input.markRestDay === false) {
        await db
          .update(appState)
          .set({ restDayDate: null })
          .where(eq(appState.id, 1));
      } else {
        await markRestDay(
          db,
          typeof input.markRestDay === "string" ? input.markRestDay : todayEt
        );
      }
    }

    if (input.deferToEvening !== undefined) {
      if (input.deferToEvening === false) {
        await db
          .update(appState)
          .set({ deferredToEveningDate: null })
          .where(eq(appState.id, 1));
      } else {
        await deferToEvening(
          db,
          typeof input.deferToEvening === "string"
            ? input.deferToEvening
            : todayEt
        );
      }
    }

    if (normalizedManual) {
      await logManualActivity(db, normalizedManual);
    }

    if (input.toggleChannel) {
      await db
        .update(youtubeChannels)
        .set({ enabled: input.toggleChannel.enabled })
        .where(eq(youtubeChannels.id, input.toggleChannel.id));
    }

    if (input.addChannel) {
      await db
        .insert(youtubeChannels)
        .values({
          id: `ch-${randomUUID().slice(0, 8)}`,
          channelId: input.addChannel.channelId,
          channelName: input.addChannel.channelName,
          defaultBucket: input.addChannel.defaultBucket,
          enabled: true,
        })
        .onConflictDoNothing({ target: youtubeChannels.channelId });
    }

    const dashboard = await loadSerializedDashboard();
    return noStoreJson(dashboard);
  } catch (err) {
    logServerError("PATCH /api/state", err);
    return noStoreJson({ error: "Failed to update state" }, { status: 500 });
  }
}
