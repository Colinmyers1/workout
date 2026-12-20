import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "../../../../../../../db";
import { workoutSessions } from "../../../../../../../db/schema";
import {
  isValidSessionId,
  readJsonBodyWithLimit,
} from "../../../../../../../lib/security";
import { loadSerializedSession } from "@/lib/dashboard-loader";
import { updateDemoSessionStatus } from "@/lib/demo-store";
import {
  isDemoFallbackAllowed,
  logServerError,
  noStoreJson,
  requireOwnerMutation,
  requireOwnerSession,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 32 * 1024;

const patchSessionSchema = z.object({
  status: z.enum(["completed", "skipped", "deferred_evening"]),
});

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const owner = await requireOwnerSession(request.headers);
  if (!owner) {
    return noStoreJson({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await context.params;
  if (!isValidSessionId(id)) {
    return noStoreJson({ error: "Invalid session ID" }, { status: 400 });
  }

  try {
    const session = await loadSerializedSession(id);
    if (!session) {
      return noStoreJson({ error: "Session not found" }, { status: 404 });
    }
    return noStoreJson({ session });
  } catch (err) {
    logServerError("GET /api/sessions/[id]", err);
    return noStoreJson({ error: "Failed to load session" }, { status: 500 });
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireOwnerMutation(request);
  if (!auth.authorized) {
    return auth.response;
  }

  const { id } = await context.params;
  if (!isValidSessionId(id)) {
    return noStoreJson({ error: "Invalid session ID" }, { status: 400 });
  }

  const bodyResult = await readJsonBodyWithLimit(request, MAX_BODY_BYTES);
  if (!bodyResult.ok) {
    return noStoreJson(
      { error: bodyResult.error },
      { status: bodyResult.status }
    );
  }

  const parsed = patchSessionSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return noStoreJson({ error: "Invalid status" }, { status: 400 });
  }

  const { status } = parsed.data;

  if (isDemoFallbackAllowed()) {
    const updated = updateDemoSessionStatus(id, status);
    if (!updated) {
      return noStoreJson({ error: "Session not found" }, { status: 404 });
    }
    return noStoreJson({ session: updated });
  }

  try {
    const db = getDb();
    const [existing] = await db
      .select({ id: workoutSessions.id })
      .from(workoutSessions)
      .where(eq(workoutSessions.id, id))
      .limit(1);

    if (!existing) {
      return noStoreJson({ error: "Session not found" }, { status: 404 });
    }

    await db
      .update(workoutSessions)
      .set({
        status,
        ...(status === "completed" ? { completedAt: new Date() } : {}),
      })
      .where(eq(workoutSessions.id, id));

    const updated = await loadSerializedSession(id);
    return noStoreJson({ session: updated });
  } catch (err) {
    logServerError("PATCH /api/sessions/[id]", err);
    return noStoreJson({ error: "Failed to update session" }, { status: 500 });
  }
}
