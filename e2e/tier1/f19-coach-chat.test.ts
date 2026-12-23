import { describe, expect, it } from "vitest";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 1 — F-19: Streaming Coach Chat Drawer + /api/chat", () => {
  it("replies via loopback Ollama mock on POST /api/chat with zero tools sent", async () => {
    const ctx = await createIsolatedApp({ withOllamaMock: true });
    try {
      ctx.ollamaMock!.state.responseText =
        "Focus on quality reps today. Begin with the warm-up.";
      const res = await ctx.client.postJson("/api/chat", {
        message: "What should I focus on today?",
      });
      expect(res.status).toBe(200);
      const data = res.json<{
        conversationId: string;
        assistantMessage: { role: string; content: string };
      }>();
      expect(data.conversationId).toBeTruthy();
      expect(data.assistantMessage.role).toBe("assistant");
      expect(data.assistantMessage.content.length).toBeGreaterThan(0);

      expect(ctx.ollamaMock!.payloads.length).toBeGreaterThanOrEqual(1);
      for (const p of ctx.ollamaMock!.payloads) {
        expect(p.tools).toBeUndefined();
      }
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("uses calm deterministic fallback when PATHFIT_LLM_MODE=none", async () => {
    const ctx = await createIsolatedApp({
      serverOptions: { llmMode: "none" },
    });
    try {
      const res = await ctx.client.postJson("/api/chat", {
        message: "Check my readiness for today.",
      });
      expect(res.status).toBe(200);
      const data = res.json<{
        conversationId: string;
        assistantMessage: { content: string };
      }>();
      expect(data.assistantMessage.content.length).toBeGreaterThan(5);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("persists user and assistant turns in chat_messages and retrieves via GET /api/chat", async () => {
    const ctx = await createIsolatedApp({ withOllamaMock: true });
    try {
      const post = await ctx.client.postJson("/api/chat", {
        message: "How is my week pacing?",
      });
      expect(post.status).toBe(200);
      const { conversationId } = post.json<{ conversationId: string }>();

      const get = await ctx.client.get(
        `/api/chat?conversationId=${encodeURIComponent(conversationId)}`,
      );
      expect(get.status).toBe(200);
      const body = get.json<{
        conversationId: string;
        messages: Array<{ role: string; content: string }>;
      }>();
      expect(body.conversationId).toBe(conversationId);
      expect(body.messages.length).toBe(2);
      expect(body.messages[0].role).toBe("user");
      expect(body.messages[1].role).toBe("assistant");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("clears conversation history on DELETE /api/chat?conversationId=...", async () => {
    const ctx = await createIsolatedApp({ withOllamaMock: true });
    try {
      const post = await ctx.client.postJson("/api/chat", { message: "Hello coach" });
      const { conversationId } = post.json<{ conversationId: string }>();

      const del = await ctx.client.delete(
        `/api/chat?conversationId=${encodeURIComponent(conversationId)}`,
      );
      expect(del.status).toBe(200);
      expect(del.json<{ ok: boolean }>().ok).toBe(true);
      expect(ctx.db.getChatMessages(conversationId).length).toBe(0);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("confirms and rejects pending A-2 proposals via POST /api/chat/confirm", async () => {
    const ctx = await createIsolatedApp();
    try {
      const now = Date.now();
      const stmt = ctx.db.sqlite.prepare(
        `INSERT INTO chat_messages (id, conversation_id, role, content, proposed_action_json, action_status, created_at) VALUES (?, ?, 'assistant', ?, ?, 'pending', ?)`,
      );
      stmt.run(
        "msg-confirm-1",
        "conv-a2",
        "Confirm updating baseline HRV to 52?",
        JSON.stringify({
          type: "update_athlete_profile",
          summary: "Update baseline HRV to 52 ms",
          before: { baselineHrv: null },
          after: { baselineHrv: 52 },
          payload: { baselineHrv: 52 },
        }),
        now,
      );
      stmt.run(
        "msg-reject-1",
        "conv-a2",
        "Confirm updating ramp mode?",
        JSON.stringify({
          type: "update_athlete_profile",
          summary: "Disable ramp mode",
          before: { rampModeEnabled: true },
          after: { rampModeEnabled: false },
          payload: { rampModeEnabled: false },
        }),
        now + 1,
      );

      const rejectRes = await ctx.client.postJson("/api/chat/confirm", {
        messageId: "msg-reject-1",
        decision: "reject",
      });
      expect(rejectRes.status).toBe(200);
      expect(rejectRes.json<{ message: { actionStatus: string } }>().message.actionStatus).toBe(
        "rejected",
      );
      expect(ctx.db.getAppState()?.ramp_mode_enabled).toBe(1);

      const confirmRes = await ctx.client.postJson("/api/chat/confirm", {
        messageId: "msg-confirm-1",
        decision: "confirm",
      });
      expect(confirmRes.status).toBe(200);
      expect(confirmRes.json<{ message: { actionStatus: string } }>().message.actionStatus).toBe(
        "confirmed",
      );
      expect(ctx.db.getAppState()?.baseline_hrv).toBe(52);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
