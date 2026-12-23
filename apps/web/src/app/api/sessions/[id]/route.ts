import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "../../../../../../../db";
import { workoutSessions } from "../../../../../../../db/schema";
import {
  isValidSessionId,
  readJsonBodyWithLimit,
} from "../../../../../../../lib/security";
import { completeSessionWithDebrief } from "../../../../../../../lib/session-service";
import { loadSerializedSession } from "@/lib/dashboard-loader";
import {
  logServerError,
  noStoreJson,
  requireOwnerAuthResult,
  requireOwnerMutation,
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
  const auth = requireOwnerAuthResult(request.headers);
  if (!auth.ok) {
    return noStoreJson({ error: auth.error }, { status: auth.status });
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
  const auth = requireOwnerMutation(request);
  if ("response" in auth) {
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

  try {
    const db = getDb();
    const existing = db
      .select({ id: workoutSessions.id, status: workoutSessions.status })
      .from(workoutSessions)
      .where(eq(workoutSessions.id, id))
      .get();

    if (!existing) {
      return noStoreJson({ error: "Session not found" }, { status: 404 });
    }

    // NEW-3 fix: route completion through completeSessionWithDebrief (idempotent,
    // preserves completedAt, updates streak/activity_logs/ramp/weeklyStrengthCount).
    if (status === "completed") {
      await completeSessionWithDebrief(db, id, {});
      const updated = await loadSerializedSession(id);
      return noStoreJson({ session: updated });
    }

    // NEW-3 fix: forbid invalid completed -> skipped | deferred_evening downgrade.
    if (existing.status === "completed") {
      return noStoreJson(
        { error: "Cannot change status of a completed session" },
        { status: 409 }
      );
    }

    const updateResult = db
      .update(workoutSessions)
      .set({
        status,
        completedAt: null,
      })
      .where(
        and(
          eq(workoutSessions.id, id),
          ne(workoutSessions.status, "completed")
        )
      )
      .run();

    if (updateResult.changes === 0) {
      const current = db
        .select({ status: workoutSessions.status })
        .from(workoutSessions)
        .where(eq(workoutSessions.id, id))
        .get();
      if (!current) {
        return noStoreJson({ error: "Session not found" }, { status: 404 });
      }
      return noStoreJson(
        { error: "Cannot change status of a completed session" },
        { status: 409 }
      );
    }

    const updated = await loadSerializedSession(id);
    return noStoreJson({ session: updated });
  } catch (err) {
    logServerError("PATCH /api/sessions/[id]", err);
    return noStoreJson({ error: "Failed to update session" }, { status: 500 });
  }
}
