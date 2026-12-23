import { count } from "drizzle-orm";
import { getDb } from "../../../../../../../db";
import { pushSubscriptions } from "../../../../../../../db/schema";
import { getNotifierMode } from "../../../../../../../lib/env";
import {
  getWebPushPublicKey,
  isWebPushConfigured,
} from "../../../../../../../lib/notifier";
import {
  logServerError,
  noStoreJson,
  requireOwnerAuthResult,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = requireOwnerAuthResult(request.headers);
  if (!auth.ok) {
    return noStoreJson({ error: auth.error }, { status: auth.status });
  }

  try {
    const db = getDb();
    const row = db
      .select({ value: count() })
      .from(pushSubscriptions)
      .get();

    const configured = isWebPushConfigured();
    return noStoreJson({
      enabled: getNotifierMode() === "webpush",
      configured,
      publicKey: configured ? getWebPushPublicKey() : null,
      subscribedCount: row?.value ?? 0,
    });
  } catch (err) {
    logServerError("GET /api/push/vapid-key", err);
    return noStoreJson(
      { error: "Failed to load notification status" },
      { status: 500 }
    );
  }
}
