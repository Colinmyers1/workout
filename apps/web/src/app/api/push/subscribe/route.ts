import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "../../../../../../../db";
import { pushSubscriptions } from "../../../../../../../db/schema";
import { isValidHttpsPushEndpoint } from "../../../../../../../lib/notifier";
import { readJsonBodyWithLimit } from "../../../../../../../lib/security";
import {
  logServerError,
  noStoreJson,
  requireOwnerMutation,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 4 * 1024;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

const subscribeSchema = z
  .object({
    endpoint: z
      .string()
      .trim()
      .min(10)
      .max(2048)
      .refine(
        isValidHttpsPushEndpoint,
        "Subscription endpoint must be a valid HTTPS URL"
      ),
    keys: z
      .object({
        p256dh: z
          .string()
          .trim()
          .min(16)
          .max(256)
          .regex(BASE64URL_RE, "Invalid p256dh key"),
        auth: z
          .string()
          .trim()
          .min(8)
          .max(128)
          .regex(BASE64URL_RE, "Invalid auth secret"),
      })
      .strict(),
  })
  .strict();

export async function POST(request: Request) {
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

  const parsed = subscribeSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return noStoreJson(
      { error: "Invalid push subscription payload" },
      { status: 400 }
    );
  }

  const { endpoint, keys } = parsed.data;

  try {
    const db = getDb();
    const existing = db
      .select({ id: pushSubscriptions.id })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, endpoint))
      .get();

    if (existing) {
      db.update(pushSubscriptions)
        .set({
          p256dh: keys.p256dh,
          auth: keys.auth,
        })
        .where(eq(pushSubscriptions.id, existing.id))
        .run();
      return noStoreJson({ ok: true, id: existing.id });
    }

    const id = `push-${randomUUID()}`;
    db.insert(pushSubscriptions)
      .values({
        id,
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        createdAt: new Date(),
      })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: {
          p256dh: keys.p256dh,
          auth: keys.auth,
        },
      })
      .run();

    const stored = db
      .select({ id: pushSubscriptions.id })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, endpoint))
      .get();

    return noStoreJson({ ok: true, id: stored?.id ?? id });
  } catch (err) {
    logServerError("POST /api/push/subscribe", err);
    return noStoreJson(
      { error: "Failed to save push subscription" },
      { status: 500 }
    );
  }
}
