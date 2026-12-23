import path from "node:path";
import { describe, expect, it } from "vitest";
import webpush from "web-push";
import { runPathfitTick } from "../helpers/cli.js";
import { PHI_CANARY_STRINGS, TEST_GARMIN_API_KEY, ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import { createGarminMockServer, createWebPushMockServer } from "../helpers/mocks.js";

describe("Tier 3 — Garmin Faults, Key Expiry & DST Fall-Back Pairwise Flows", () => {
  it("Pair 7: garmin_key_expiry and morning_dispatch fire together on single automatic tick at 06:45 ET", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-t3-p7-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/p7");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-p7', ?, ?, ?, ?)`,
      )
      .run(device.endpoint, device.p256dh, device.auth, Date.now());

    try {
      // 2026-01-15 06:45 EST = 11:45 UTC; no --slot so both morning_dispatch and garmin_key_expiry run
      const tick = await runPathfitTick(["--now", "2026-01-15T11:45:00Z"], {
        PATHFIT_DB_PATH: dbPath,
        GARMIN_KEY_EXPIRES_AT: "2026-01-25",
        PATHFIT_LLM_MODE: "none",
        PATHFIT_NOTIFIER: "webpush",
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: "mailto:owner@example.com",
        NODE_EXTRA_CA_CERTS: pushMock.certPath,
      });
      expect(tick.exitCode).toBe(0);

      expect(db.getSessions().length).toBe(1);
      const bodies = pushMock.deliveries.map((d) => d.decryptedJson?.body);
      expect(bodies).toContain(ZERO_PHI_COPY_TABLE.morning_ready.body);
      expect(bodies).toContain(ZERO_PHI_COPY_TABLE.garmin_key_expiry.body);

      const runs = db.getScheduleRuns();
      expect(runs.some((r) => r.schedule_id === "morning_dispatch" && r.status === "completed")).toBe(
        true,
      );
      expect(runs.some((r) => r.schedule_id === "garmin_key_expiry" && r.status === "completed")).toBe(
        true,
      );
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("Pair 8: Garmin 401 -> needs_reauth -> daytime_sweep zero-PHI push -> 24h cooldown suppresses duplicate alerts", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-t3-p8-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();
    db.ensureAppState({
      last_overnight_sleep_hours: 4.9,
      last_overnight_hrv: 32,
      athlete_profile_json: JSON.stringify({ injuriesOrNotes: "left knee pain" }),
    });

    const garmin = await createGarminMockServer(teardown);
    garmin.state.tokenFault = "401";

    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/p8");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-p8', ?, ?, ?, ?)`,
      )
      .run(device.endpoint, device.p256dh, device.auth, Date.now());

    try {
      const env = {
        PATHFIT_DB_PATH: dbPath,
        GARMIN_API_BASE_URL: garmin.baseUrl,
        GARMIN_PERSONAL_API_KEY: TEST_GARMIN_API_KEY,
        PATHFIT_LLM_MODE: "none",
        PATHFIT_NOTIFIER: "webpush",
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: "mailto:owner@example.com",
        NODE_EXTRA_CA_CERTS: pushMock.certPath,
      };

      // First failure during daytime_sweep -> sets needs_reauth + sends 1 zero-PHI garmin_reauth push
      const sweep1 = await runPathfitTick(
        ["--slot", "daytime_sweep", "--now", "2026-01-15T22:30:00Z"],
        env,
      );
      expect(sweep1.exitCode).toBe(0);
      expect(db.getAppState()?.garmin_status).toBe("needs_reauth");
      expect(db.getAppState()?.garmin_needs_reauth_alerted_at).not.toBeNull();

      const reauthAlerts1 = pushMock.deliveries.filter(
        (d) => d.decryptedJson?.body === ZERO_PHI_COPY_TABLE.garmin_reauth.body,
      );
      expect(reauthAlerts1.length).toBe(1);
      const serialized = JSON.stringify(reauthAlerts1[0].decryptedJson);
      for (const canary of PHI_CANARY_STRINGS) {
        expect(serialized).not.toContain(canary);
      }

      // 15 minutes later in evening_retry (within 24h cooldown) -> still 401, zero extra garmin_reauth alert!
      const evening = await runPathfitTick(
        ["--slot", "evening_retry", "--now", "2026-01-15T22:45:00Z"],
        env,
      );
      expect(evening.exitCode).toBe(0);
      const reauthAlerts2 = pushMock.deliveries.filter(
        (d) => d.decryptedJson?.body === ZERO_PHI_COPY_TABLE.garmin_reauth.body,
      );
      expect(reauthAlerts2.length).toBe(1);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("Pair 22: pathfit-tick fall-back DST repeated 01:00-02:00 hour + 06:45/06:55 EST double-window idempotency", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-t3-p22-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/p22");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-p22', ?, ?, ?, ?)`,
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

      // 2026-11-01 fall-back: 05:30Z = 01:30 EDT, 06:30Z = 01:30 EST -> neither triggers morning_dispatch
      const edt0130 = await runPathfitTick(["--now", "2026-11-01T05:30:00Z"], env);
      const est0130 = await runPathfitTick(["--now", "2026-11-01T06:30:00Z"], env);
      expect(edt0130.exitCode).toBe(0);
      expect(est0130.exitCode).toBe(0);
      expect(db.getSessions().length).toBe(0);

      // 06:45 EST = 11:45Z and 06:55 EST = 11:55Z -> exactly 1 session & 1 push
      await runPathfitTick(["--now", "2026-11-01T11:45:00Z"], env);
      await runPathfitTick(["--now", "2026-11-01T11:55:00Z"], env);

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
