import path from "node:path";
import { describe, expect, it } from "vitest";
import webpush from "web-push";
import { runPathfitTick } from "../helpers/cli.js";
import { TEST_GARMIN_API_KEY, ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import {
  createGarminMockServer,
  createOllamaMockServer,
  createWebPushMockServer,
} from "../helpers/mocks.js";

describe("Tier 4 — Scenario 5: Evening Win via Garmin Walk (0 LLM)", () => {
  it("detects >=15m Garmin walk at daytime_sweep and emits generic evening_win push with ZERO Ollama calls", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-t4-s05-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const garmin = await createGarminMockServer(teardown);
    const ollama = await createOllamaMockServer(teardown);
    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/s05");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-s05', ?, ?, ?, ?)`,
      )
      .run(device.endpoint, device.p256dh, device.auth, Date.now());

    // Morning session was created but missed (still pending)
    db.sqlite
      .prepare(
        `INSERT INTO workout_sessions (id, scheduled_date, slot, skill_used, main_video_ids_json, status) VALUES ('sess-11111111-1111-4111-8111-555555555555', '2026-01-15', 'morning', 'morning-strength', '["vid-str-1"]', 'pending')`,
      )
      .run();

    // Afternoon 20m Garmin walk
    garmin.state.activities = [
      {
        activityId: "gm-afternoon-walk",
        activityName: "Lunchtime Walk",
        activityType: { typeKey: "walking" },
        startTimeGMT: "2026-01-15T18:00:00.000Z",
        duration: 1200,
        averageHR: 108,
      },
    ];

    try {
      const env = {
        PATHFIT_DB_PATH: dbPath,
        GARMIN_API_BASE_URL: garmin.baseUrl,
        GARMIN_PERSONAL_API_KEY: TEST_GARMIN_API_KEY,
        PATHFIT_LLM_MODE: "ollama",
        OLLAMA_BASE_URL: ollama.baseUrl,
        PATHFIT_NOTIFIER: "webpush",
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: "mailto:owner@example.com",
        NODE_EXTRA_CA_CERTS: pushMock.certPath,
      };

      const sweep = await runPathfitTick(
        ["--slot", "daytime_sweep", "--now", "2026-01-15T22:30:00Z"],
        env,
      );
      expect(sweep.exitCode).toBe(0);
      expect(db.getActivityLogs().length).toBe(1);
      expect(db.getAppState()?.current_streak).toBe(1);

      const evening = await runPathfitTick(
        ["--slot", "evening_retry", "--now", "2026-01-15T22:45:00Z"],
        env,
      );
      expect(evening.exitCode).toBe(0);
      expect(ollama.requests.length).toBe(0);
      expect(db.getSessions().length).toBe(1); // zero rescue sessions created
      expect(pushMock.deliveries.length).toBe(1);
      expect(pushMock.deliveries[0].decryptedJson?.body).toBe(
        ZERO_PHI_COPY_TABLE.evening_win.body,
      );
    } finally {
      await teardown.cleanupAll();
    }
  });
});
