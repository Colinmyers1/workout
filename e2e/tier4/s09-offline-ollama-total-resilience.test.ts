import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 4 — Scenario 9: Offline Ollama Total Resilience", () => {
  it("keeps /api/chat, morning_dispatch, and sunday_review fully functional with deterministic fallback when Ollama port is closed", async () => {
    const ctx = await createIsolatedApp({ withOllamaMock: true });
    try {
      const closedOllamaUrl = ctx.ollamaMock!.baseUrl;
      await ctx.ollamaMock!.close();

      // 1. Interactive chat falls back calmly without 500
      const chat = await ctx.client.postJson("/api/chat", {
        message: "How should I adjust my training today?",
      });
      expect(chat.status).toBe(200);
      const chatBody = chat.json<{ assistantMessage: { content: string } }>();
      expect(chatBody.assistantMessage.content.length).toBeGreaterThan(10);

      // 2. morning_dispatch and sunday_review ticks succeed with PATHFIT_LLM_MODE=ollama pointing at closed port
      const env = {
        PATHFIT_DB_PATH: ctx.dbPath,
        PATHFIT_LLM_MODE: "ollama",
        OLLAMA_BASE_URL: closedOllamaUrl,
        PATHFIT_NOTIFIER: "none",
      };

      const morning = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"],
        env,
      );
      expect(morning.exitCode).toBe(0);
      expect(ctx.db.getSessions().length).toBe(1);

      const sunday = await runPathfitTick(
        ["--slot", "sunday_review", "--now", "2026-01-18T23:00:00Z"],
        env,
      );
      expect(sunday.exitCode).toBe(0);

      const runs = ctx.db.getScheduleRuns();
      expect(runs.every((r) => r.status === "completed")).toBe(true);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
