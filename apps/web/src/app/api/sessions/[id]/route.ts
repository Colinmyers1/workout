import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "../../../../../../../db";
import { workoutSessions } from "../../../../../../../db/schema";
import {
  loadSerializedSession,
} from "@/lib/dashboard-loader";
import { updateDemoSessionStatus } from "@/lib/demo-store";
import { isDemoFallbackAllowed, requireOwnerSession } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const patchSessionSchema = z.object({
  status: z.enum(["completed", "skipped", "deferred_evening"]),
});

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const owner = await requireOwnerSession(request.headers);
  if (!owner) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await context.params;
  try {
    const session = await loadSerializedSession(id);
    if (!session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json({ session });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to load session";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const owner = await requireOwnerSession(request.headers);
  if (!owner) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = patchSessionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid status", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const { id } = await context.params;
  const { status } = parsed.data;

  if (isDemoFallbackAllowed()) {
    const updated = updateDemoSessionStatus(id, status);
    if (!updated) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json({ session: updated });
  }

  try {
    const db = getDb();
    const [existing] = await db
      .select({ id: workoutSessions.id })
      .from(workoutSessions)
      .where(eq(workoutSessions.id, id))
      .limit(1);

    if (!existing) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    await db
      .update(workoutSessions)
      .set({
        status,
        ...(status === "completed" ? { completedAt: new Date() } : {}),
      })
      .where(eq(workoutSessions.id, id));

    const updated = await loadSerializedSession(id);
    return NextResponse.json({ session: updated });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to update session";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
