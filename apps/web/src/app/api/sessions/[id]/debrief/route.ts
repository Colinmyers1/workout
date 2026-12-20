import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "../../../../../../../../db";
import { completeSessionWithDebrief } from "../../../../../../../../lib/session-service";
import { serializeSession } from "@/lib/dashboard-loader";
import { completeDemoSessionWithDebrief } from "@/lib/demo-store";
import { isDemoFallbackAllowed, requireOwnerSession } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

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
  const owner = await requireOwnerSession(request.headers);
  if (!owner) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = debriefSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid debrief payload", details: parsed.error.flatten() },
      { status: 400 }
    );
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

  const { id } = await context.params;

  if (isDemoFallbackAllowed()) {
    const result = completeDemoSessionWithDebrief(id, {
      rpe: data.rpe ?? null,
      trainerNote: data.trainerNote?.trim() || null,
      benchmark,
    });
    if (!result) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json(result);
  }

  try {
    const result = await completeSessionWithDebrief(getDb(), id, {
      rpe: data.rpe ?? null,
      trainerNote: data.trainerNote?.trim() || null,
      benchmark,
    });

    return NextResponse.json({
      ...result,
      session: serializeSession(result.session),
      appState: {
        ...result.appState,
        garminNeedsReauthAlertedAt: result.appState.garminNeedsReauthAlertedAt
          ? result.appState.garminNeedsReauthAlertedAt.toISOString()
          : null,
        lastGarminSyncAt: result.appState.lastGarminSyncAt
          ? result.appState.lastGarminSyncAt.toISOString()
          : null,
      },
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to complete session debrief";
    const status = message.toLowerCase().includes("not found") ? 404 : 500;
    return NextResponse.json({ error: message }, { status });
  }
}
