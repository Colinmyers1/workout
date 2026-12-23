import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { createIsolatedApp, type IsolatedAppContext } from "../helpers/fixtures.js";

describe("Tier 1 — F-23: Zero-PHI Web Push PWA Notifier", () => {
  let ctx: IsolatedAppContext;

  beforeAll(async () => {
    ctx = await createIsolatedApp({ withWebPushMock: true });
  });

  afterAll(async () => {
    await ctx.teardown.cleanupAll();
  });

  beforeEach(() => {
    ctx.webPushMock!.reset();
    ctx.db.sqlite.exec("DELETE FROM push_subscriptions;");
  });

  it("returns VAPID status and publicKey from GET /api/push/vapid-key", async () => {
    const res = await ctx.client.get("/api/push/vapid-key");
    expect(res.status).toBe(200);
    const data = res.json<{
      enabled: boolean;
      configured: boolean;
      publicKey: string | null;
      subscribedCount: number;
    }>();
    expect(data.enabled).toBe(true);
    expect(data.configured).toBe(true);
    expect(data.publicKey).toBe(ctx.vapidKeys!.publicKey);
    expect(data.subscribedCount).toBe(0);
  });

  it("stores HTTPS push subscription via POST /api/push/subscribe", async () => {
    const device = ctx.webPushMock!.createDeviceSubscription("/push/dev-1");
    const res = await ctx.client.postJson("/api/push/subscribe", {
      endpoint: device.endpoint,
      keys: { p256dh: device.p256dh, auth: device.auth },
    });
    expect(res.status).toBe(200);
    expect(res.json<{ ok: boolean; id: string }>().ok).toBe(true);
    expect(ctx.db.getPushSubscriptions().length).toBe(1);
  });

  it("removes subscription via POST /api/push/unsubscribe", async () => {
    const device = ctx.webPushMock!.createDeviceSubscription("/push/dev-2");
    await ctx.client.postJson("/api/push/subscribe", {
      endpoint: device.endpoint,
      keys: { p256dh: device.p256dh, auth: device.auth },
    });
    expect(ctx.db.getPushSubscriptions().length).toBe(1);

    const unsub = await ctx.client.postJson("/api/push/unsubscribe", {
      endpoint: device.endpoint,
    });
    expect(unsub.status).toBe(200);
    expect(ctx.db.getPushSubscriptions().length).toBe(0);
  });

  it("sends RFC 8291 encrypted push via POST /api/push/test and decrypts cleanly", async () => {
    const device = ctx.webPushMock!.createDeviceSubscription("/push/dev-test");
    await ctx.client.postJson("/api/push/subscribe", {
      endpoint: device.endpoint,
      keys: { p256dh: device.p256dh, auth: device.auth },
    });

    const res = await ctx.client.postJson("/api/push/test", {});
    expect(res.status).toBe(200);
    const body = res.json<{ sent: number; failed: number; pruned: number; skipped: boolean }>();
    expect(body.sent).toBe(1);
    expect(body.failed).toBe(0);
    expect(body.skipped).toBe(false);

    expect(ctx.webPushMock!.deliveries.length).toBe(1);
    const delivery = ctx.webPushMock!.deliveries[0];
    expect(delivery.decryptedJson).not.toBeNull();
    expect(delivery.decryptedJson?.title).toBe(ZERO_PHI_COPY_TABLE.test.title);
  });

  it("serves valid PWA manifest.webmanifest and icon assets", async () => {
    const manifestRes = await ctx.client.get("/manifest.webmanifest");
    expect(manifestRes.status).toBe(200);
    const manifest = manifestRes.json<{ name: string; icons: Array<{ src: string }> }>();
    expect(manifest.name).toContain("PathFit");
    expect(manifest.icons.length).toBeGreaterThan(0);

    const iconRes = await ctx.client.get("/icon-192.png");
    expect(iconRes.status).toBe(200);
  });
});
