import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { PHI_CANARY_STRINGS, REPO_ROOT, ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 4 — Scenario 12: Web Push Multi-Device Lifecycle & Stale Endpoint Pruning", () => {
  it("subscribes 2 devices, delivers RFC 8291 push to active, prunes 410 retired, verifies push-only sw.js, and unsubscribes", async () => {
    const ctx = await createIsolatedApp({
      withWebPushMock: true,
      appStateOverrides: {
        last_overnight_sleep_hours: 4.9,
        last_overnight_hrv: 32,
        athlete_profile_json: JSON.stringify({ injuriesOrNotes: "left knee pain" }),
      },
    });
    try {
      const devLive = ctx.webPushMock!.createDeviceSubscription("/push/live-macbook");
      const devRetired = ctx.webPushMock!.createDeviceSubscription("/push/retired-iphone");
      ctx.webPushMock!.setStatusForPath("/push/live-macbook", 201);
      ctx.webPushMock!.setStatusForPath("/push/retired-iphone", 410);

      for (const dev of [devLive, devRetired]) {
        const sub = await ctx.client.postJson("/api/push/subscribe", {
          endpoint: dev.endpoint,
          keys: { p256dh: dev.p256dh, auth: dev.auth },
        });
        expect(sub.status).toBe(200);
      }
      expect(ctx.db.getPushSubscriptions().length).toBe(2);

      // morning_dispatch delivers to live and prunes 410 retired
      const tick = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"],
        {
          PATHFIT_DB_PATH: ctx.dbPath,
          PATHFIT_LLM_MODE: "none",
          PATHFIT_NOTIFIER: "webpush",
          VAPID_PUBLIC_KEY: ctx.vapidKeys!.publicKey,
          VAPID_PRIVATE_KEY: ctx.vapidKeys!.privateKey,
          VAPID_SUBJECT: "mailto:owner@example.com",
          NODE_EXTRA_CA_CERTS: ctx.webPushMock!.certPath,
        },
      );
      expect(tick.exitCode).toBe(0);

      const liveDelivery = ctx.webPushMock!.deliveries.find(
        (d) => d.pathname === "/push/live-macbook",
      );
      expect(liveDelivery?.statusSent).toBe(201);
      expect(liveDelivery?.decryptedJson?.body).toBe(ZERO_PHI_COPY_TABLE.morning_ready.body);
      const copyPayload = JSON.stringify({
        title: liveDelivery?.decryptedJson?.title,
        body: liveDelivery?.decryptedJson?.body,
        tag: liveDelivery?.decryptedJson?.tag,
      });
      for (const canary of PHI_CANARY_STRINGS) {
        expect(copyPayload).not.toContain(canary);
      }
      expect(String(liveDelivery?.decryptedJson?.url ?? "")).toMatch(
        /^\/s\/sess-[0-9a-f-]+$/,
      );

      const afterPrune = ctx.db.getPushSubscriptions();
      expect(afterPrune.length).toBe(1);
      expect(afterPrune[0].endpoint).toBe(devLive.endpoint);

      // sw.js contract: zero fetch / CacheStorage, served with no-store
      const swPath = path.join(REPO_ROOT, "apps", "web", "public", "sw.js");
      const swCode = fs.readFileSync(swPath, "utf8");
      expect(swCode).not.toMatch(/addEventListener\s*\(\s*['"]fetch['"]/);
      expect(swCode).not.toContain("caches.");
      const swRes = await ctx.client.get("/sw.js");
      expect(swRes.status).toBe(200);
      expect(swRes.header("cache-control")).toContain("no-store");

      // Unsubscribe remaining device
      const unsub = await ctx.client.postJson("/api/push/unsubscribe", {
        endpoint: devLive.endpoint,
      });
      expect(unsub.status).toBe(200);
      expect(ctx.db.getPushSubscriptions().length).toBe(0);
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
