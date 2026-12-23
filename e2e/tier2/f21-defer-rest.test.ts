import path from "node:path";
import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { getTodayEt } from "../helpers/date.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import { createIsolatedApp } from "../helpers/fixtures.js";
import { createOllamaMockServer, createWebPushMockServer } from "../helpers/mocks.js";
import webpush from "web-push";

describe("Tier 2 — F-21: Snooze/Defer & Rest Day Boundaries & Security", () => {
  it("yesterday's deferred_to_evening_date does NOT silence today's five_min_nudge", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f21-yest-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();
    db.ensureAppState({ deferred_to_evening_date: "2026-01-14" });

    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/f21");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-1', ?, ?, ?, ?)`,
      )
      .run(device.endpoint, device.p256dh, device.auth, Date.now());

    try {
      const env = {
        PATHFIT_DB_PATH: dbPath,
        PATHFIT_LLM_MODE: "none",
        PATHFIT_NOTIFIER: "webpush",
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: "mailto:owner@example.com",
        NODE_EXTRA_CA_CERTS: pushMock.certPath,
      };
      await runPathfitTick(["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"], env);
      pushMock.reset();

      const nudge = await runPathfitTick(
        ["--slot", "five_min_nudge", "--now", "2026-01-15T12:05:00Z"],
        env,
      );
      expect(nudge.exitCode).toBe(0);
      expect(pushMock.deliveries.length).toBe(1);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("rest day preserves streak and suppresses morning_dispatch, five_min_nudge, and last_call with 0 LLM / 0 push", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f21-rest-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();
    db.ensureAppState({ rest_day_date: "2026-01-15", current_streak: 9 });

    const ollama = await createOllamaMockServer(teardown);
    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/rest");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-rest', ?, ?, ?, ?)`,
      )
      .run(device.endpoint, device.p256dh, device.auth, Date.now());

    try {
      const env = {
        PATHFIT_DB_PATH: dbPath,
        PATHFIT_LLM_MODE: "ollama",
        OLLAMA_BASE_URL: ollama.baseUrl,
        PATHFIT_NOTIFIER: "webpush",
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: "mailto:owner@example.com",
        NODE_EXTRA_CA_CERTS: pushMock.certPath,
      };
      await runPathfitTick(["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"], env);
      await runPathfitTick(["--slot", "five_min_nudge", "--now", "2026-01-15T12:05:00Z"], env);
      await runPathfitTick(["--slot", "last_call", "--now", "2026-01-16T01:30:00Z"], env);

      expect(ollama.requests.length).toBe(0);
      expect(pushMock.deliveries.length).toBe(0);
      expect(db.getSessions().length).toBe(0);
      expect(db.getAppState()?.current_streak).toBe(9);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("uses zero-guilt Stoic phrasing for rest-day and defer responses", async () => {
    const ctx = await createIsolatedApp({ serverOptions: { llmMode: "none" } });
    try {
      const res = await ctx.client.postJson("/api/chat", {
        message: "Taking a rest day today",
      });
      expect(res.status).toBe(200);
      const text = res.json<{ assistantMessage: { content: string } }>().assistantMessage.content
        .toLowerCase();
      expect(text).not.toMatch(/lazy|failed|(?<!zero\s)(?<!no\s)\bguilt\b|shame|slacking/);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("blocks unauthenticated and cross-site CSRF defer/rest mutations with 401/403", async () => {
    const ctx = await createIsolatedApp();
    try {
      const unauth = await ctx.client.patchJson(
        "/api/state",
        { deferToEvening: true },
        { ownerEmail: null },
      );
      expect(unauth.status).toBe(401);

      const csrf = await ctx.client.patchJson(
        "/api/state",
        { markRestDay: true },
        { secFetchSite: "cross-site", origin: "https://evil.example.com" },
      );
      expect(csrf.status).toBe(403);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("does NOT downgrade an already-completed session when deferToEvening is triggered", async () => {
    const ctx = await createIsolatedApp();
    try {
      const today = getTodayEt();
      const created = await ctx.client.postJson("/api/sessions", {
        skillUsed: "morning-strength",
        scheduledDate: today,
        mainVideoIds: ["vid-str-1"],
      });
      const { sessionId } = created.json<{ sessionId: string }>();
      await ctx.client.postJson(`/api/sessions/${sessionId}/debrief`, { rpe: 6 });

      const deferRes = await ctx.client.patchJson("/api/state", { deferToEvening: true });
      expect(deferRes.status).toBe(200);

      const session = ctx.db.getSessions().find((s) => s.id === sessionId);
      expect(session?.status).toBe("completed");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
