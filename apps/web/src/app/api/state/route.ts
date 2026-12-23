import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { ensureAppStateRow, getDb } from "../../../../../../db";
import { appState, youtubeChannels } from "../../../../../../db/schema";
import { getEasternDateString } from "../../../../../../lib/coaching-rules";
import {
  isValidIsoCalendarDate,
  isValidYouTubeChannelId,
  readJsonBodyWithLimit,
} from "../../../../../../lib/security";
import {
  deferToEvening,
  logManualActivity,
  markRestDay,
} from "../../../../../../lib/session-service";
import { loadSerializedDashboard } from "@/lib/dashboard-loader";
import {
  logServerError,
  noStoreJson,
  requireOwnerMutation,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 32 * 1024;

const isoCalendarDateSchema = z
  .string()
  .refine(isValidIsoCalendarDate, "Invalid calendar date");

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
  markRestDay: z.union([z.boolean(), isoCalendarDateSchema]).optional(),
  deferToEvening: z.union([z.boolean(), isoCalendarDateSchema]).optional(),
  logManualActivity: z
    .object({
      category: z.enum(["strength", "cardio", "mobility", "other"]),
      durationMin: z.number().min(1).max(480).optional(),
      durationSec: z.number().int().min(60).max(28800).optional(),
      rpe: z.number().int().min(1).max(10).nullable().optional(),
      trainerNote: z.string().max(1000).nullable().optional(),
      localDate: isoCalendarDateSchema.optional(),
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
  const auth = requireOwnerMutation(request);
  if ("response" in auth) {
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

  try {
    const db = getDb();
    ensureAppStateRow(db);
    const todayEt = getEasternDateString();

    if (typeof input.rampModeEnabled === "boolean") {
      db.update(appState)
        .set({ rampModeEnabled: input.rampModeEnabled })
        .where(eq(appState.id, 1))
        .run();
    }

    if (input.markRestDay !== undefined) {
      if (input.markRestDay === false) {
        db.update(appState)
          .set({ restDayDate: null })
          .where(eq(appState.id, 1))
          .run();
      } else {
        await markRestDay(
          db,
          typeof input.markRestDay === "string" ? input.markRestDay : todayEt
        );
      }
    }

    if (input.deferToEvening !== undefined) {
      if (input.deferToEvening === false) {
        db.update(appState)
          .set({ deferredToEveningDate: null })
          .where(eq(appState.id, 1))
          .run();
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
      db.update(youtubeChannels)
        .set({ enabled: input.toggleChannel.enabled })
        .where(eq(youtubeChannels.id, input.toggleChannel.id))
        .run();
    }

    if (input.addChannel) {
      db.insert(youtubeChannels)
        .values({
          id: `ch-${randomUUID().slice(0, 8)}`,
          channelId: input.addChannel.channelId,
          channelName: input.addChannel.channelName,
          defaultBucket: input.addChannel.defaultBucket,
          enabled: true,
        })
        .onConflictDoNothing({ target: youtubeChannels.channelId })
        .run();
    }

    const dashboard = await loadSerializedDashboard();
    return noStoreJson(dashboard);
  } catch (err) {
    logServerError("PATCH /api/state", err);
    return noStoreJson({ error: "Failed to update state" }, { status: 500 });
  }
}
