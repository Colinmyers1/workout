import path from "node:path";
import { describe, expect, it } from "vitest";
import webpush from "web-push";
import { runPathfitTick } from "../helpers/cli.js";
import { PHI_CANARY_STRINGS, ZERO_PHI_COPY_TABLE } from "../helpers/constants.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import { createGarminMockServer, createOllamaMockServer, createWebPushMockServer } from "../helpers/mocks.js";

describe("Tier 2 — F-22: pathfit-tick.ts Idempotency, DST & Fault Boundaries", () => {
  it("prevents duplicate session or duplicate push on repeated (schedule_id, local_date) ticks", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f22-idem-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/idem");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-idem', ?, ?, ?, ?)`,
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
      await runPathfitTick(["--slot", "morning_dispatch", "--now", "2026-01-15T11:50:00Z"], env);

      expect(db.getSessions().length).toBe(1);
      expect(pushMock.deliveries.length).toBe(1);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("five_min_nudge does NOT fire if todaySession.scheduledDate !== todayEt (A-14)", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f22-a14-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    // Only yesterday's pending session exists — no morning_dispatch yet today
    db.sqlite
      .prepare(
        `INSERT INTO workout_sessions (id, scheduled_date, slot, skill_used, main_video_ids_json, status) VALUES ('sess-11111111-1111-4111-8111-444444444444', '2026-01-14', 'morning', 'morning-strength', '["vid-str-1"]', 'pending')`,
      )
      .run();

    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/a14");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-a14', ?, ?, ?, ?)`,
      )
      .run(device.endpoint, device.p256dh, device.auth, Date.now());

    try {
      const res = await runPathfitTick(
        ["--slot", "five_min_nudge", "--now", "2026-01-15T12:05:00Z"],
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
      expect(res.exitCode).toBe(0);
      expect(pushMock.deliveries.length).toBe(0);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("evaluates America/New_York wall-clock windows across spring-forward (2026-03-08) and fall-back (2026-11-01) DST transitions (E-19)", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f22-dst-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    try {
      // 2026-03-08 is US spring-forward (EDT = UTC-4): 06:45 EDT = 10:45 UTC
      const spring = await runPathfitTick(
        ["--now", "2026-03-08T10:45:00Z"],
        { PATHFIT_DB_PATH: dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
      );
      expect(spring.exitCode).toBe(0);
      expect(
        db.getScheduleRuns().some((r) => r.schedule_id === "morning_dispatch" && r.local_date === "2026-03-08"),
      ).toBe(true);

      // 2026-11-01 is US fall-back (EST = UTC-5): 06:45 EST = 11:45 UTC; second tick at 11:50 UTC must be idempotent
      const fall1 = await runPathfitTick(
        ["--now", "2026-11-01T11:45:00Z"],
        { PATHFIT_DB_PATH: dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
      );
      const fall2 = await runPathfitTick(
        ["--now", "2026-11-01T11:50:00Z"],
        { PATHFIT_DB_PATH: dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
      );
      expect(fall1.exitCode).toBe(0);
      expect(fall2.exitCode).toBe(0);
      expect(
        db.getSessions().filter((s) => s.scheduled_date === "2026-11-01").length,
      ).toBe(1);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("emits garmin_key_expiry alert once per day when GARMIN_KEY_EXPIRES_AT <= 14 days away (E-16)", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f22-exp-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    const pushMock = await createWebPushMockServer(path.join(dir, "certs"), teardown);
    const device = pushMock.createDeviceSubscription("/push/expiry");
    const vapid = webpush.generateVAPIDKeys();
    db.sqlite
      .prepare(
        `INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, created_at) VALUES ('sub-exp', ?, ?, ?, ?)`,
      )
      .run(device.endpoint, device.p256dh, device.auth, Date.now());

    try {
      const env = {
        PATHFIT_DB_PATH: dbPath,
        GARMIN_KEY_EXPIRES_AT: "2026-01-25", // 10 days after 2026-01-15
        PATHFIT_LLM_MODE: "none",
        PATHFIT_NOTIFIER: "webpush",
        VAPID_PUBLIC_KEY: vapid.publicKey,
        VAPID_PRIVATE_KEY: vapid.privateKey,
        VAPID_SUBJECT: "mailto:owner@example.com",
        NODE_EXTRA_CA_CERTS: pushMock.certPath,
      };
      await runPathfitTick(["--now", "2026-01-15T11:45:00Z"], env);
      await runPathfitTick(["--now", "2026-01-15T22:30:00Z"], env);

      const expiryDeliveries = pushMock.deliveries.filter(
        (d) => d.decryptedJson?.body === ZERO_PHI_COPY_TABLE.garmin_key_expiry.body,
      );
      expect(expiryDeliveries.length).toBe(1);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("records sanitized error_code (<= 80 chars) and zero-PHI output on fatal/fault errors", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f22-err-", teardown);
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
    garmin.state.tokenFault = "500";
    const ollama = await createOllamaMockServer(teardown);
    ollama.state.fault = "500";

    try {
      const res = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"],
        {
          PATHFIT_DB_PATH: dbPath,
          GARMIN_API_BASE_URL: garmin.baseUrl,
          GARMIN_PERSONAL_API_KEY: "secret-garmin-key-should-never-leak",
          PATHFIT_LLM_MODE: "ollama",
          OLLAMA_BASE_URL: ollama.baseUrl,
          PATHFIT_NOTIFIER: "none",
        },
      );
      expect(res.exitCode).toBe(0);
      const combined = res.stdout + res.stderr;
      expect(combined).not.toContain("secret-garmin-key-should-never-leak");
      for (const canary of PHI_CANARY_STRINGS) {
        expect(combined).not.toContain(canary);
      }
      for (const run of db.getScheduleRuns()) {
        if (run.error_code) {
          expect(String(run.error_code).length).toBeLessThanOrEqual(80);
        }
      }
    } finally {
      await teardown.cleanupAll();
    }
  });
});
