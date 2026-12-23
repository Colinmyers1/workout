import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { TEST_GARMIN_API_KEY, ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { createIsolatedApp } from "../helpers/fixtures.js";

describe("Tier 4 — Scenario 8: Garmin Key Expiry & Re-Auth Incident Response", () => {
  it("emits daily single expiry push <=14d, enforces 24h reauth cooldown on 401, surfaces badge, and recovers on valid key", async () => {
    const ctx = await createIsolatedApp({
      withGarminMock: true,
      withWebPushMock: true,
      serverOptions: { garminKeyExpiresAt: "2026-01-25" },
    });
    try {
      const device = ctx.webPushMock!.createDeviceSubscription("/push/s08");
      await ctx.client.postJson("/api/push/subscribe", {
        endpoint: device.endpoint,
        keys: { p256dh: device.p256dh, auth: device.auth },
      });

      const tickEnv = {
        PATHFIT_DB_PATH: ctx.dbPath,
        GARMIN_API_BASE_URL: ctx.garminMock!.baseUrl,
        GARMIN_PERSONAL_API_KEY: TEST_GARMIN_API_KEY,
        GARMIN_KEY_EXPIRES_AT: "2026-01-25",
        PATHFIT_LLM_MODE: "none",
        PATHFIT_NOTIFIER: "webpush",
        VAPID_PUBLIC_KEY: ctx.vapidKeys!.publicKey,
        VAPID_PRIVATE_KEY: ctx.vapidKeys!.privateKey,
        VAPID_SUBJECT: "mailto:owner@example.com",
        NODE_EXTRA_CA_CERTS: ctx.webPushMock!.certPath,
      };

      // 1. Key expires in 10 days -> single garmin_key_expiry push on first tick, none on second same-day tick
      await runPathfitTick(["--now", "2026-01-15T11:45:00Z"], tickEnv);
      await runPathfitTick(["--now", "2026-01-15T22:30:00Z"], tickEnv);
      const expiryPushes = ctx.webPushMock!.deliveries.filter(
        (d) => d.decryptedJson?.body === ZERO_PHI_COPY_TABLE.garmin_key_expiry.body,
      );
      expect(expiryPushes.length).toBe(1);

      // 2. Later Garmin returns 401 -> needs_reauth badge + single 24h cooldown alert across repeated ticks
      ctx.garminMock!.state.tokenFault = "401";
      await runPathfitTick(["--slot", "daytime_sweep", "--now", "2026-01-16T22:30:00Z"], tickEnv);
      await runPathfitTick(["--slot", "evening_retry", "--now", "2026-01-16T22:45:00Z"], tickEnv);

      const reauthPushes = ctx.webPushMock!.deliveries.filter(
        (d) => d.decryptedJson?.body === ZERO_PHI_COPY_TABLE.garmin_reauth.body,
      );
      expect(reauthPushes.length).toBe(1);

      const dashBad = await ctx.client.get("/api/dashboard");
      expect(dashBad.json<{ appState: { garminStatus: string } }>().appState.garminStatus).toBe(
        "needs_reauth",
      );
      const htmlBad = await ctx.client.get("/");
      expect(htmlBad.text).toContain("Needs Re-auth");

      // 3. Valid key restored -> manual sync restores connected status
      ctx.garminMock!.reset();
      const recover = await ctx.client.postJson("/api/garmin/sync", {});
      expect(recover.status).toBe(200);
      expect(recover.json<{ status: string }>().status).toBe("connected");
      expect(ctx.db.getAppState()?.garmin_status).toBe("connected");
    } finally {
      await ctx.teardown.cleanupAll();
    }
  });
});
