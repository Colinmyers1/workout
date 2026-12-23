import { z } from "zod";
import { getDb } from "../../../../../../../../db";
import {
  isValidSessionId,
  readJsonBodyWithLimit,
} from "../../../../../../../../lib/security";
import { completeSessionWithDebrief } from "../../../../../../../../lib/session-service";
import { serializeAppState, serializeSession } from "@/lib/dashboard-loader";
import {
  logServerError,
  noStoreJson,
  requireOwnerMutation,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 32 * 1024;

const debriefSchema = z.object({
  rpe: z.number().int().min(1).max(10).nullable().optional(),
  trainerNote: z.string().max(1000).nullable().optional(),
  exerciseName: z.string().max(120).optional(),
  weight: z.number().positive().max(2000).nullable().optional(),
  reps: z.number().int().positive().max(500).nullable().optional(),
  category: z.enum(["strength", "cardio", "bodyweight"]).optional(),
  benchmark: z
    .object({
      exerciseName: z.string().min(1).max(120),
      category: z.enum(["strength", "cardio", "bodyweight"]).default("strength"),
      metricValue: z.number().positive().max(2000),
      reps: z.number().int().positive().max(500).nullable().optional(),
      rpe: z.number().int().min(1).max(10).nullable().optional(),
    })
    .nullable()
    .optional(),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const auth = requireOwnerMutation(request);
  if ("response" in auth) {
    return auth.response;
  }

  const { id } = await context.params;
  if (!isValidSessionId(id)) {
    return noStoreJson({ error: "Invalid session ID" }, { status: 400 });
  }

  const bodyResult = await readJsonBodyWithLimit(request, MAX_BODY_BYTES);
  if (!bodyResult.ok) {
    return noStoreJson(
      { error: bodyResult.error },
      { status: bodyResult.status }
    );
  }

  const parsed = debriefSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return noStoreJson({ error: "Invalid debrief payload" }, { status: 400 });
  }

  const data = parsed.data;
  const trimmedExercise = data.exerciseName?.trim();
  const benchmark =
    data.benchmark !== undefined
      ? data.benchmark
      : trimmedExercise && typeof data.weight === "number"
        ? {
            exerciseName: trimmedExercise,
            category: data.category ?? "strength",
            metricValue: data.weight,
            reps: data.reps ?? null,
            rpe: data.rpe ?? null,
          }
        : null;

  try {
    const result = await completeSessionWithDebrief(getDb(), id, {
      rpe: data.rpe ?? null,
      trainerNote: data.trainerNote?.trim() || null,
      benchmark,
    });

    const serializedLog = result.activityLog
      ? {
          id: result.activityLog.id,
          localDate: result.activityLog.localDate,
          startedAt: result.activityLog.startedAt
            ? result.activityLog.startedAt.toISOString()
            : null,
          source: result.activityLog.source,
          category: result.activityLog.category,
          durationSec: result.activityLog.durationSec,
          rpe: result.activityLog.rpe ?? null,
          sessionId: result.activityLog.sessionId ?? null,
          garminActivityId: result.activityLog.garminActivityId ?? null,
          avgHr: result.activityLog.avgHr ?? null,
          calories: result.activityLog.calories ?? null,
          trainerNote: result.activityLog.trainerNote ?? null,
        }
      : null;

    const serializedBench = result.benchmark
      ? {
          id: result.benchmark.id,
          recordedAt: result.benchmark.recordedAt,
          category: result.benchmark.category,
          exerciseName: result.benchmark.exerciseName,
          metricValue: result.benchmark.metricValue,
          reps: result.benchmark.reps ?? null,
          rpe: result.benchmark.rpe ?? null,
          source: result.benchmark.source,
        }
      : null;

    // Explicit allowlist serialization (W-16a — zero object spreads).
    return noStoreJson({
      session: serializeSession(result.session),
      alreadyCompleted: result.alreadyCompleted,
      activityLog: serializedLog,
      benchmark: serializedBench,
      appState: serializeAppState(result.appState),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (message.toLowerCase().includes("not found")) {
      return noStoreJson({ error: "Session not found" }, { status: 404 });
    }
    logServerError("POST /api/sessions/[id]/debrief", err);
    return noStoreJson(
      { error: "Failed to save session debrief" },
      { status: 500 }
    );
  }
}
