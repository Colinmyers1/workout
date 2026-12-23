import path from "node:path";
import { describe, expect, it } from "vitest";
import { runPathfitTick } from "../helpers/cli.js";
import { TEST_GARMIN_API_KEY } from "../helpers/constants.js";
import { openE2eDb } from "../helpers/db.js";
import { createTempDir, TeardownRegistry } from "../helpers/env.js";
import { createGarminMockServer, createOllamaMockServer } from "../helpers/mocks.js";

describe("Tier 1 — F-22: Consolidated scripts/pathfit-tick.ts + launchd", () => {
  it("--slot morning_dispatch creates 1 morning session and schedule_runs row", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f22-morn-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    try {
      const res = await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"],
        { PATHFIT_DB_PATH: dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
      );
      expect(res.exitCode).toBe(0);
      expect(db.getSessions().length).toBe(1);
      expect(db.getSessions()[0].scheduled_date).toBe("2026-01-15");
      const runs = db.getScheduleRuns();
      expect(
        runs.some((r) => r.schedule_id === "morning_dispatch" && r.local_date === "2026-01-15" && r.status === "completed"),
      ).toBe(true);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("--slot five_min_nudge runs cleanly after morning_dispatch with 0 LLM calls", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f22-nudge-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();
    const ollama = await createOllamaMockServer(teardown);

    try {
      await runPathfitTick(
        ["--slot", "morning_dispatch", "--now", "2026-01-15T11:45:00Z"],
        { PATHFIT_DB_PATH: dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
      );
      const nudge = await runPathfitTick(
        ["--slot", "five_min_nudge", "--now", "2026-01-15T12:05:00Z"],
        {
          PATHFIT_DB_PATH: dbPath,
          PATHFIT_LLM_MODE: "ollama",
          OLLAMA_BASE_URL: ollama.baseUrl,
          PATHFIT_NOTIFIER: "none",
        },
      );
      expect(nudge.exitCode).toBe(0);
      expect(ollama.requests.length).toBe(0);
      expect(
        db.getScheduleRuns().some((r) => r.schedule_id === "five_min_nudge" && r.status === "completed"),
      ).toBe(true);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("--slot daytime_sweep syncs Garmin with 0 LLM calls", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f22-sweep-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();
    const garmin = await createGarminMockServer(teardown);
    const ollama = await createOllamaMockServer(teardown);

    try {
      const sweep = await runPathfitTick(
        ["--slot", "daytime_sweep", "--now", "2026-01-15T22:30:00Z"],
        {
          PATHFIT_DB_PATH: dbPath,
          GARMIN_API_BASE_URL: garmin.baseUrl,
          GARMIN_PERSONAL_API_KEY: TEST_GARMIN_API_KEY,
          PATHFIT_LLM_MODE: "ollama",
          OLLAMA_BASE_URL: ollama.baseUrl,
          PATHFIT_NOTIFIER: "none",
        },
      );
      expect(sweep.exitCode).toBe(0);
      expect(garmin.requests.length).toBeGreaterThan(0);
      expect(ollama.requests.length).toBe(0);
      expect(db.getAppState()?.garmin_status).toBe("connected");
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("--slot evening_retry handles wonDay with 0 LLM calls and rescue when uncompleted", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f22-evening-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();
    const ollama = await createOllamaMockServer(teardown);

    db.sqlite
      .prepare(
        `INSERT INTO activity_logs (id, local_date, source, category, duration_sec) VALUES ('win-1', '2026-01-15', 'garmin', 'cardio', 1200)`,
      )
      .run();
    db.ensureAppState({ last_garmin_sync_at: Date.parse("2026-01-15T22:40:00Z") });

    try {
      const wonRes = await runPathfitTick(
        ["--slot", "evening_retry", "--now", "2026-01-15T22:45:00Z"],
        {
          PATHFIT_DB_PATH: dbPath,
          PATHFIT_LLM_MODE: "ollama",
          OLLAMA_BASE_URL: ollama.baseUrl,
          PATHFIT_NOTIFIER: "none",
        },
      );
      expect(wonRes.exitCode).toBe(0);
      expect(ollama.requests.length).toBe(0);
      expect(db.getSessions().length).toBe(0);

      // Next day without active mins -> rescue creates evening + streak saver
      const rescueRes = await runPathfitTick(
        ["--slot", "evening_retry", "--now", "2026-01-16T22:45:00Z"],
        {
          PATHFIT_DB_PATH: dbPath,
          PATHFIT_LLM_MODE: "none",
          PATHFIT_NOTIFIER: "none",
        },
      );
      expect(rescueRes.exitCode).toBe(0);
      expect(db.getSessions().length).toBeGreaterThanOrEqual(1);
    } finally {
      await teardown.cleanupAll();
    }
  });

  it("executes last_call, night_prep, and sunday_review slots cleanly", async () => {
    const teardown = new TeardownRegistry();
    const dir = createTempDir("pathfit-f22-late-", teardown);
    const dbPath = path.join(dir, "pathfit.db");
    const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
    teardown.register(() => db.close());
    db.seedMinimalCatalog();

    try {
      const lastCall = await runPathfitTick(
        ["--slot", "last_call", "--now", "2026-01-16T01:30:00Z"], // 20:30 EST on 2026-01-15
        { PATHFIT_DB_PATH: dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
      );
      expect(lastCall.exitCode).toBe(0);

      const nightPrep = await runPathfitTick(
        ["--slot", "night_prep", "--now", "2026-01-16T02:30:00Z"], // 21:30 EST on 2026-01-15
        { PATHFIT_DB_PATH: dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
      );
      expect(nightPrep.exitCode).toBe(0);

      const sunday = await runPathfitTick(
        ["--slot", "sunday_review", "--now", "2026-01-18T23:00:00Z"], // Sun 18:00 EST
        { PATHFIT_DB_PATH: dbPath, PATHFIT_LLM_MODE: "none", PATHFIT_NOTIFIER: "none" },
      );
      expect(sunday.exitCode).toBe(0);

      const runIds = db.getScheduleRuns().map((r) => r.schedule_id);
      expect(runIds).toContain("last_call");
      expect(runIds).toContain("night_prep");
      expect(runIds).toContain("sunday_review");
    } finally {
      await teardown.cleanupAll();
    }
  });
});
