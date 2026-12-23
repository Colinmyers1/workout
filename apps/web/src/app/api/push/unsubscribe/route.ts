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

const unsubscribeSchema = z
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

  const parsed = unsubscribeSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return noStoreJson(
      { error: "Invalid unsubscribe payload" },
      { status: 400 }
    );
  }

  try {
    const db = getDb();
    db.delete(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, parsed.data.endpoint))
      .run();

    return noStoreJson({ ok: true });
  } catch (err) {
    logServerError("POST /api/push/unsubscribe", err);
    return noStoreJson(
      { error: "Failed to remove push subscription" },
      { status: 500 }
    );
  }
}
