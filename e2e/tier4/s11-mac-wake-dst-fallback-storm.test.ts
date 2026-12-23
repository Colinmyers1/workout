import path from "node:path";
import { describe, expect, it } from "vitest";
import webpush from "web-push";
import { runPathfitTick } from "../helpers/cli.js";
import { ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import { createWebPushMockServer } from "../helpers/mocks.js";

describe("Tier 4 — Scenario 11: Mac Wake Catch-Up & DST Fall-Back Duplicate Tick Storm", () => {
  it("handles concurrent and repeated ticks across 2026-11-01 DST fall-back with exactly 1 session and 1 push", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-t4-s11-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/s11");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-s11', ?, ?, ?, ?)`,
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

      // Fall-back repeated 01:30 EDT (05:30Z) and 01:30 EST (06:30Z)
      const early1 = await runPathfitTick(["--now", "2026-11-01T05:30:00Z"], env);
      const early2 = await runPathfitTick(["--now", "2026-11-01T06:30:00Z"], env);
      expect(early1.exitCode).toBe(0);
      expect(early2.exitCode).toBe(0);
      expect(db.getSessions().length).toBe(0);

      // Concurrent Mac wake storm at 06:45 EST (11:45Z) + catch-up ticks at 11:50Z and 11:55Z
      const storm = await Promise.all([
        runPathfitTick(["--now", "2026-11-01T11:45:00Z"], env),
        runPathfitTick(["--now", "2026-11-01T11:46:00Z"], env),
        runPathfitTick(["--now", "2026-11-01T11:47:00Z"], env),
      ]);
      for (const r of storm) {
        expect(r.exitCode).toBe(0);
      }

      const catchUp = await runPathfitTick(["--now", "2026-11-01T11:55:00Z"], env);
      expect(catchUp.exitCode).toBe(0);

      expect(db.getSessions().filter((s) => s.scheduled_date === "2026-11-01").length).toBe(1);
      const morningPushes = pushMock.deliveries.filter(
        (d) => d.decryptedJson?.body === ZERO_PHI_COPY_TABLE.morning_ready.body,
      );
      expect(morningPushes.length).toBe(1);
    } finally {
      await teardown.cleanupAll();
    }
  });
});
