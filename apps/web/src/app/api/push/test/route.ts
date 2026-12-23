import { z } from "zod";
import { getDb } from "../../../../../../../db";
import { sendZeroPhiNotification } from "../../../../../../../lib/notifier";
import {
  hasJsonContentType,
  readOptionalJsonWithLimit,
} from "../../../../../../../lib/security";
import {
  logServerError,
  noStoreJson,
  requireOwnerMutation,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 4 * 1024;
const testBodySchema = z.object({}).strict().optional();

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

  const parsed = testBodySchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return noStoreJson(
      { error: "Invalid test notification payload" },
      { status: 400 }
    );
  }

  try {
    const result = await sendZeroPhiNotification(getDb(), "test", "/");
    return noStoreJson(result);
  } catch (err) {
    logServerError("POST /api/push/test", err);
    return noStoreJson(
      { error: "Failed to send test notification" },
      { status: 500 }
    );
  }
}
