import { z } from "zod";
import { getDb } from "../../../../../../../db";
import {
  ingestGarminPayload,
  syncGarminDaily,
  type GarminDailyPayload,
} from "../../../../../../../lib/garmin-client";
import {
  isDemoFallbackAllowed,
  logServerError,
  noStoreJson,
  requireOwnerOrInternalSecret,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 256 * 1024;
const MAX_ACTIVITIES = 200;

const activitySchema = z.object({
  garminActivityId: z
    .string()
    .min(1)
    .max(120)
    .regex(/^[A-Za-z0-9._-]+$/),
  localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startedAt: z.string().max(64).nullable().optional(),
  category: z.enum(["strength", "cardio", "mobility", "other"]),
  durationSec: z.number().int().nonnegative().max(86400),
  avgHr: z.number().int().positive().max(260).nullable().optional(),
  calories: z.number().int().nonnegative().max(20000).nullable().optional(),
  name: z.string().max(240).nullable().optional(),
});

const syncRequestSchema = z
  .object({
    localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    sleepHours: z.number().nonnegative().max(24).nullable().optional(),
    hrv: z.number().nonnegative().max(400).nullable().optional(),
    baselineHrv: z.number().nonnegative().max(400).nullable().optional(),
    weeklyIntensityMins: z.number().int().nonnegative().max(10080).nullable().optional(),
    activities: z.array(activitySchema).max(MAX_ACTIVITIES).optional(),
    rotatedEncryptedTokens: z
      .object({
        ciphertext: z.string().min(1).max(100000),
        iv: z.string().min(1).max(32),
        authTag: z.string().min(1).max(32),
      })
      .nullable()
      .optional(),
  })
  .optional();

async function readOptionalJsonWithLimit(
  request: Request,
  maxBytes: number
): Promise<
  { ok: true; data: unknown } | { ok: false; status: 400 | 413; error: string }
> {
  const declaredLen = request.headers.get("content-length");
  if (declaredLen) {
    const parsedLen = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return { ok: false, status: 413, error: "Request body too large" };
    }
  }

  let raw = "";
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return { ok: false, status: 413, error: "Request body too large" };
          }
          chunks.push(value);
        }
      }
    } catch {
      return { ok: false, status: 400, error: "Failed to read request body" };
    }
    raw = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
  } else {
    raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > maxBytes) {
      return { ok: false, status: 413, error: "Request body too large" };
    }
  }

  if (!raw.trim()) {
    return { ok: true, data: undefined };
  }

  try {
    return { ok: true, data: JSON.parse(raw) };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON body" };
  }
}

export async function POST(request: Request) {
  const authResult = await requireOwnerOrInternalSecret(request);
  if (!authResult.authorized) {
    return noStoreJson(
      { error: authResult.error },
      { status: authResult.status }
    );
  }

  const bodyResult = await readOptionalJsonWithLimit(request, MAX_BODY_BYTES);
  if (!bodyResult.ok) {
    return noStoreJson(
      { error: bodyResult.error },
      { status: bodyResult.status }
    );
  }

  const parsed = syncRequestSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return noStoreJson(
      { error: "Invalid Garmin sync payload" },
      { status: 400 }
    );
  }

  if (isDemoFallbackAllowed()) {
    return noStoreJson({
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
