import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "../../../../../../../db";
import { storeEncryptedGarminTokens } from "../../../../../../../lib/garmin-client";
import {
  isDemoFallbackAllowed,
  requireOwnerOrInternalSecret,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const tokensSchema = z.object({
  rawTokenDump: z.union([z.string().min(1), z.record(z.string(), z.unknown())]),
  garminEmail: z.string().email().nullable().optional(),
});

export async function POST(request: Request) {
  const authResult = await requireOwnerOrInternalSecret(request);
  if (!authResult.authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = tokensSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid Garmin tokens payload", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  if (isDemoFallbackAllowed()) {
    return NextResponse.json(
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
    return NextResponse.json({
      ok: true,
      garminStatus: "connected",
      updatedAt: saved.updatedAt,
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to store Garmin tokens";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
