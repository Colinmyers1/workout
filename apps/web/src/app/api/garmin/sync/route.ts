import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "../../../../../../../db";
import {
  ingestGarminPayload,
  syncGarminDaily,
  type GarminDailyPayload,
} from "../../../../../../../lib/garmin-client";
import {
  isDemoFallbackAllowed,
  requireOwnerOrInternalSecret,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const activitySchema = z.object({
  garminActivityId: z.string().min(1),
  localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startedAt: z.string().nullable().optional(),
  category: z.enum(["strength", "cardio", "mobility", "other"]),
  durationSec: z.number().int().nonnegative(),
  avgHr: z.number().int().positive().nullable().optional(),
  calories: z.number().int().nonnegative().nullable().optional(),
  name: z.string().nullable().optional(),
});

const syncRequestSchema = z
  .object({
    localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    sleepHours: z.number().nonnegative().nullable().optional(),
    hrv: z.number().nonnegative().nullable().optional(),
    baselineHrv: z.number().nonnegative().nullable().optional(),
    weeklyIntensityMins: z.number().int().nonnegative().nullable().optional(),
    activities: z.array(activitySchema).optional(),
    rotatedEncryptedTokens: z
      .object({
        ciphertext: z.string().min(1),
        iv: z.string().min(1),
        authTag: z.string().min(1),
      })
      .nullable()
      .optional(),
  })
  .optional();

export async function POST(request: Request) {
  const authResult = await requireOwnerOrInternalSecret(request);
  if (!authResult.authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let rawBody: unknown = undefined;
  const text = await request.text();
  if (text.trim().length > 0) {
    try {
      rawBody = JSON.parse(text);
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
  }

  const parsed = syncRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid Garmin sync payload", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  if (isDemoFallbackAllowed()) {
    return NextResponse.json({
      status: "unconfigured",
      mergedCount: 0,
      insertedCount: 0,
      skippedDuplicateCount: 0,
      weeklyIntensityMins: 68,
      weeklyStrengthCount: 1,
      currentStreak: 3,
      error: "DATABASE_URL is not configured in local demo preview mode.",
    });
  }

  const data = parsed.data;
  const hasPushPayload =
    data !== undefined &&
    (data.activities !== undefined ||
      data.sleepHours !== undefined ||
      data.hrv !== undefined ||
      data.baselineHrv !== undefined ||
      data.weeklyIntensityMins !== undefined ||
      data.rotatedEncryptedTokens !== undefined);

  try {
    const db = getDb();
    const result = hasPushPayload
      ? await ingestGarminPayload(db, data as GarminDailyPayload)
      : await syncGarminDaily(db, { localDate: data?.localDate });

    const statusCode =
      result.status === "needs_reauth"
        ? 401
        : result.status === "error"
          ? 502
          : 200;
    return NextResponse.json(result, { status: statusCode });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Garmin sync failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
