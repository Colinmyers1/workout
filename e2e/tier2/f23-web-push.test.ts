import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import webpush from "web-push";
import { runPathfitTick } from "../helpers/cli.js";
import { PHI_CANARY_STRINGS, REPO_ROOT, ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import { createIsolatedApp } from "../helpers/fixtures.js";
import { createWebPushMockServer } from "../helpers/mocks.js";

describe("Tier 2 — F-23: Zero-PHI Web Push Security, sw.js & Pruning", () => {
  it("emits strictly generic copy containing ZERO canary PHI on morning_dispatch (E-20)", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f23-zerophi-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();
    db.ensureAppState({
      last_overnight_sleep_hours: 4.9,
      last_overnight_hrv: 32,
      baseline_hrv: 50,
      athlete_profile_json: JSON.stringify({ injuriesOrNotes: "left knee pain" }),
    });

    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/phi");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-phi', ?, ?, ?, ?)`,
      )
      .run(device.endpoint, device.p256dh, device.auth, Date.now());

    try {
      const tick = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"],
        {
          PATHFIT_DB_PATH: dbPath,
          PATHFIT_LLM_MODE: "none",
          PATHFIT_NOTIFIER: "webpush",
          VAPID_PUBLIC_KEY: vapid.publicKey,
          VAPID_PRIVATE_KEY: vapid.privateKey,
          VAPID_SUBJECT: "mailto:owner@example.com",
          NODE_EXTRA_CA_CERTS: pushMock.certPath,
        },
      );
      expect(tick.exitCode).toBe(0);
      expect(pushMock.deliveries.length).toBe(1);

      const decrypted = pushMock.deliveries[0].decryptedJson!;
      expect(decrypted.title).toBe(ZERO_PHI_COPY_TABLE.morning_ready.title);
      expect(decrypted.body).toBe(ZERO_PHI_COPY_TABLE.morning_ready.body);

      const serialized = JSON.stringify(decrypted);
      for (const canary of PHI_CANARY_STRINGS) {
        expect(serialized).not.toContain(canary);
      }
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("rejects non-HTTPS http:// push subscription endpoint with 400", async () => {
    const ctx = await createIsolatedApp({ withWebPushMock: true });
    try {
      const res = await ctx.client.postJson("/api/push/subscribe", {
        endpoint: "http://127.0.0.1:9999/insecure",
        keys: { p256dh: "abc", auth: "def" },
      });
      expect(res.status).toBe(400);
      expect(ctx.db.getPushSubscriptions().length).toBe(0);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("automatically prunes 404 and 410 expired subscriptions from push_subscriptions", async () => {
    const ctx = await createIsolatedApp({ withWebPushMock: true });
    try {
      const d410 = ctx.webPushMock!.createDeviceSubscription("/push/gone");
      const d404 = ctx.webPushMock!.createDeviceSubscription("/push/missing");
      const d201 = ctx.webPushMock!.createDeviceSubscription("/push/active");
      ctx.webPushMock!.setStatusForPath("/push/gone", 410);
      ctx.webPushMock!.setStatusForPath("/push/missing", 404);
      ctx.webPushMock!.setStatusForPath("/push/active", 201);

      for (const d of [d410, d404, d201]) {
        await ctx.client.postJson("/api/push/subscribe", {
          endpoint: d.endpoint,
          keys: { p256dh: d.p256dh, auth: d.auth },
        });
      }
      expect(ctx.db.getPushSubscriptions().length).toBe(3);

      const testPush = await ctx.client.postJson("/api/push/test", {});
      expect(testPush.status).toBe(200);
      const body = testPush.json<{ sent: number; pruned: number }>();
      expect(body.sent).toBe(1);
      expect(body.pruned).toBe(2);

      const remaining = ctx.db.getPushSubscriptions();
      expect(remaining.length).toBe(1);
      expect(remaining[0].endpoint).toBe(d201.endpoint);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("push-only sw.js has ZERO fetch listener and ZERO CacheStorage usage, and serves with no-store", async () => {
    const swPath = path.join(REPO_ROOT, "apps", "web", "public", "sw.js");
    const swCode = fs.readFileSync(swPath, "utf8");
    expect(swCode).toContain("push");
    expect(swCode).toContain("notificationclick");
    expect(swCode).not.toMatch(/addEventListener\s*\(\s*['"]fetch['"]/);
    expect(swCode).not.toMatch(/onfetch\s*=/);
    expect(swCode).not.toContain("caches.");
    expect(swCode).not.toContain("CacheStorage");

    const ctx = await createIsolatedApp({ withWebPushMock: true });
    try {
      const res = await ctx.client.get("/sw.js");
      expect(res.status).toBe(200);
      expect(res.header("cache-control")).toContain("no-store");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });

  it("sanitizes targetPath in push notifications against open redirects (//evil.com)", async () => {
    const ctx = await createIsolatedApp({ withWebPushMock: true });
    try {
      const device = ctx.webPushMock!.createDeviceSubscription("/push/redir");
      await ctx.client.postJson("/api/push/subscribe", {
        endpoint: device.endpoint,
        keys: { p256dh: device.p256dh, auth: device.auth },
      });

      const res = await ctx.client.postJson("/api/push/test", {
        targetPath: "//evil.example.com/phish",
      });
      expect(res.status).toBe(400);
      expect(ctx.webPushMock!.deliveries.length).toBe(0);

      const { execFileSync } = await import("node:child_process");
      const { REPO_ROOT } = await import("../helpers/constants.js");
      const out = execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "-e",
          'import { buildZeroPhiNotification } from "./lib/notifier.ts"; console.log(JSON.stringify(buildZeroPhiNotification("test", "//evil.example.com/phish")));',
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      const built = JSON.parse(out.trim()) as { url: string };
      expect(built.url).toBe("/");
      expect(built.url).not.toContain("evil.example.com");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
