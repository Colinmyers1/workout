import { z } from "zod";
import { getDb } from "../../../../../../../db";
import { applyConfirmedAction } from "../../../../../../../lib/coach-tools";
import { readJsonBodyWithLimit } from "../../../../../../../lib/security";
import { serializeAppState } from "@/lib/dashboard-loader";
import {
  logServerError,
  noStoreJson,
  requireOwnerMutation,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const MAX_CONFIRM_BODY_BYTES = 8 * 1024;

const confirmSchema = z
  .object({
    messageId: z.string().trim().min(1).max(120),
    decision: z.enum(["confirm", "reject"]),
  })
  .strict();

export async function POST(request: Request) {
  const auth = requireOwnerMutation(request);
  if ("response" in auth) {
    return auth.response;
  }

  const bodyResult = await readJsonBodyWithLimit(
    request,
    MAX_CONFIRM_BODY_BYTES
  );
  if (!bodyResult.ok) {
    return noStoreJson(
      { error: bodyResult.error },
      { status: bodyResult.status }
    );
  }

  const parsed = confirmSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return noStoreJson(
      { error: "Invalid confirmation payload" },
      { status: 400 }
    );
  }

  try {
    const db = getDb();
    const result = applyConfirmedAction(
      db,
      parsed.data.messageId,
      parsed.data.decision
    );

    if (!result.ok) {
      return noStoreJson(
        { error: result.error },
        { status: result.status }
      );
    }

    return noStoreJson({
      message: result.message,
      dashboardUpdated: result.dashboardUpdated,
      ...(result.rawAppState
        ? { appState: serializeAppState(result.rawAppState) }
        : {}),
    });
  } catch (err) {
    logServerError("POST /api/chat/confirm", err);
    return noStoreJson(
      { error: "Failed to apply confirmation decision" },
      { status: 500 }
    );
  }
}
