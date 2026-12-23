import { asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "../../../../../../db";
import { chatMessages } from "../../../../../../db/schema";
import {
  handleCoachChatTurn,
  isValidConversationId,
  MAX_CHAT_MESSAGE_CHARS,
  serializeChatMessage,
} from "../../../../../../lib/coach-tools";
import { readJsonBodyWithLimit } from "../../../../../../lib/security";
import {
  logServerError,
  noStoreJson,
  requireOwnerAuthResult,
  requireOwnerMutation,
} from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const MAX_CHAT_BODY_BYTES = 16 * 1024;
const MAX_HISTORY_MESSAGES = 100;

const postChatSchema = z
  .object({
    conversationId: z
      .string()
      .trim()
      .refine(isValidConversationId, "Invalid conversationId")
      .optional(),
    message: z.string().trim().min(1).max(MAX_CHAT_MESSAGE_CHARS),
  })
  .strict();

export async function GET(request: Request) {
  const authResult = requireOwnerAuthResult(request.headers);
  if (!authResult.ok) {
    return noStoreJson(
      { error: authResult.error },
      { status: authResult.status }
    );
  }

  const url = new URL(request.url);
  const requestedId = url.searchParams.get("conversationId")?.trim() || null;

  if (requestedId && !isValidConversationId(requestedId)) {
    return noStoreJson({ error: "Invalid conversationId" }, { status: 400 });
  }

  try {
    const db = getDb();
    let conversationId = requestedId;

    if (!conversationId) {
      const latest = db
        .select({ conversationId: chatMessages.conversationId })
        .from(chatMessages)
        .orderBy(desc(chatMessages.createdAt))
        .limit(1)
        .get();
      conversationId = latest?.conversationId ?? null;
    }

    if (!conversationId) {
      return noStoreJson({ conversationId: "default", messages: [] });
    }

    const rows = db
      .select()
      .from(chatMessages)
      .where(eq(chatMessages.conversationId, conversationId))
      .orderBy(asc(chatMessages.createdAt))
      .limit(MAX_HISTORY_MESSAGES)
      .all();

    return noStoreJson({
      conversationId,
      messages: rows.map(serializeChatMessage),
    });
  } catch (err) {
    logServerError("GET /api/chat", err);
    return noStoreJson(
      { error: "Failed to load conversation" },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  const auth = requireOwnerMutation(request);
  if ("response" in auth) {
    return auth.response;
  }

  const bodyResult = await readJsonBodyWithLimit(request, MAX_CHAT_BODY_BYTES);
  if (!bodyResult.ok) {
    return noStoreJson(
      { error: bodyResult.error },
      { status: bodyResult.status }
    );
  }

  const parsed = postChatSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return noStoreJson({ error: "Invalid chat message" }, { status: 400 });
  }

  try {
    const db = getDb();
    const result = await handleCoachChatTurn(db, {
      conversationId: parsed.data.conversationId,
      message: parsed.data.message,
    });

    return noStoreJson({
      conversationId: result.conversationId,
      assistantMessage: result.assistantMessage,
      createdSession: result.createdSession,
      dashboardUpdated: result.dashboardUpdated,
    });
  } catch (err) {
    logServerError("POST /api/chat", err);
    return noStoreJson(
      { error: "Failed to process chat message" },
      { status: 500 }
    );
  }
}

export async function DELETE(request: Request) {
  const auth = requireOwnerMutation(request, { allowEmptyBody: true });
  if ("response" in auth) {
    return auth.response;
  }

  const url = new URL(request.url);
  const conversationId = url.searchParams.get("conversationId")?.trim() || "";
  if (!isValidConversationId(conversationId)) {
    return noStoreJson({ error: "Invalid conversationId" }, { status: 400 });
  }

  try {
    const db = getDb();
    db.delete(chatMessages)
      .where(eq(chatMessages.conversationId, conversationId))
      .run();

    return noStoreJson({ ok: true });
  } catch (err) {
    logServerError("DELETE /api/chat", err);
    return noStoreJson(
      { error: "Failed to delete conversation" },
      { status: 500 }
    );
  }
}
