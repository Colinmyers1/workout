import { z } from "zod";
import { getDb } from "../../../../../../../db";
import {
  ingestGarminPayload,
  syncGarminBaseline,
  syncGarminDaily,
  type GarminDailyPayload,
} from "../../../../../../../lib/garmin-client";
import {
  hasJsonContentType,
  isValidIsoCalendarDate,
  readOptionalJsonWithLimit,
} from "../../../../../../../lib/security";
import {
  logServerError,
  noStoreJson,
  requireOwnerMutation,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_ACTIVITIES = 200;

const isoCalendarDateSchema = z
  .string()
  .refine(isValidIsoCalendarDate, "Invalid calendar date");

const activitySchema = z
  .object({
    garminActivityId: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9._-]+$/),
    localDate: isoCalendarDateSchema,
    startedAt: z.string().max(64).nullable().optional(),
    category: z.enum(["strength", "cardio", "mobility", "other"]),
    durationSec: z.number().int().nonnegative().max(86400),
    avgHr: z.number().int().positive().max(260).nullable().optional(),
    calories: z.number().int().nonnegative().max(20000).nullable().optional(),
    name: z.string().max(240).nullable().optional(),
  })
  .strict();

const syncRequestSchema = z
  .object({
    mode: z.enum(["daily", "baseline"]).optional(),
    localDate: isoCalendarDateSchema.optional(),
    sleepHours: z.number().nonnegative().max(24).nullable().optional(),
    hrv: z.number().nonnegative().max(400).nullable().optional(),
    baselineHrv: z.number().min(15).max(200).nullable().optional(),
    weeklyIntensityMins: z.number().int().nonnegative().max(10080).nullable().optional(),
    activities: z.array(activitySchema).max(MAX_ACTIVITIES).optional(),
  })
  .strict()
  .optional();

export async function POST(request: Request) {
  const auth = requireOwnerMutation(request, { allowEmptyBody: true });
  if ("response" in auth) {
    return auth.response;
  }

  const bodyResult = await readOptionalJsonWithLimit(request, MAX_BODY_BYTES);
  if (!bodyResult.ok) {
    return noStoreJson(
      { error: bodyResult.error },
      { status: bodyResult.status }
    );
  }

  if (bodyResult.data !== undefined && !hasJsonContentType(request)) {
    return noStoreJson(
      { error: "Content-Type must be application/json" },
      { status: 415 }
    );
  }

  const parsed = syncRequestSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return noStoreJson(
      { error: "Invalid Garmin sync payload" },
      { status: 400 }
    );
  }

  const data = parsed.data;
  const hasPushPayload =
    data !== undefined &&
    (data.activities !== undefined ||
      data.sleepHours !== undefined ||
      data.hrv !== undefined ||
      data.baselineHrv !== undefined ||
      data.weeklyIntensityMins !== undefined);

  if (data?.mode === "baseline" && hasPushPayload) {
    return noStoreJson(
      { error: "Baseline sync cannot be combined with push payload" },
      { status: 400 }
    );
  }

  try {
    const db = getDb();
    const result = hasPushPayload
      ? await ingestGarminPayload(db, data as GarminDailyPayload)
      : data?.mode === "baseline"
        ? await syncGarminBaseline(db, { localDate: data?.localDate })
        : await syncGarminDaily(db, { localDate: data?.localDate });

    if (result.status === "cooldown") {
      return noStoreJson(result, {
        status: 429,
        headers: {
          "Retry-After": String(result.retryAfterSec ?? 300),
        },
      });
    }

    const statusCode =
      result.status === "needs_reauth"
        ? 401
        : result.status === "error"
          ? 502
          : 200;
    const sanitized =
      result.status === "error"
        ? { ...result, error: "Garmin sync failed" }
        : result;
    return noStoreJson(sanitized, { status: statusCode });
  } catch (err) {
    logServerError("POST /api/garmin/sync", err);
    return noStoreJson({ error: "Garmin sync failed" }, { status: 500 });
  }
}
