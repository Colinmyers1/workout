import { z } from "zod";
import { getDb } from "../../../../../../../db";
import { storeEncryptedGarminTokens } from "../../../../../../../lib/garmin-client";
import { readJsonBodyWithLimit } from "../../../../../../../lib/security";
import {
  isDemoFallbackAllowed,
  logServerError,
  noStoreJson,
  requireOwnerOrInternalSecret,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 64 * 1024;

const tokensSchema = z.object({
  rawTokenDump: z.union([
    z.string().min(1).max(60000),
    z.record(z.string(), z.unknown()),
  ]),
  garminEmail: z.string().email().max(254).nullable().optional(),
});

export async function POST(request: Request) {
  const authResult = await requireOwnerOrInternalSecret(request);
  if (!authResult.authorized) {
    return noStoreJson(
      { error: authResult.error },
      { status: authResult.status }
    );
  }

  const bodyResult = await readJsonBodyWithLimit(request, MAX_BODY_BYTES);
  if (!bodyResult.ok) {
    return noStoreJson(
      { error: bodyResult.error },
      { status: bodyResult.status }
    );
  }

  const parsed = tokensSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return noStoreJson(
      { error: "Invalid Garmin tokens payload" },
      { status: 400 }
    );
  }

  if (isDemoFallbackAllowed()) {
    return noStoreJson(
      {
        error:
          "DATABASE_URL is not configured; cannot persist encrypted Garmin tokens in demo mode.",
      },
      { status: 503 }
    );
  }

  try {
    const saved = await storeEncryptedGarminTokens(
      getDb(),
      parsed.data.rawTokenDump,
      parsed.data.garminEmail ?? null
    );
    return noStoreJson({
      ok: true,
      garminStatus: "connected",
      updatedAt: saved.updatedAt,
    });
  } catch (err) {
    logServerError("POST /api/garmin/tokens", err);
    return noStoreJson(
      { error: "Failed to store Garmin tokens" },
      { status: 500 }
    );
  }
}
