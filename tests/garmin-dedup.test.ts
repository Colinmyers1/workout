import { randomBytes } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setDbOverrideForTests, type PathFitDb } from "../db";
import * as schema from "../db/schema";
import { encryptJson } from "../lib/crypto";
import {
  ingestGarminPayload,
  markGarminNeedsReauth,
} from "../lib/garmin-client";

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS videos (
  id text PRIMARY KEY,
  youtube_id text NOT NULL UNIQUE,
  channel_name text NOT NULL,
  title text NOT NULL,
  bucket text NOT NULL,
  difficulty_tier integer NOT NULL DEFAULT 1,
  duration_sec integer NOT NULL,
  last_played_at timestamptz
);

CREATE TABLE IF NOT EXISTS workout_sessions (
  id text PRIMARY KEY,
  scheduled_date date NOT NULL,
  skill_used text NOT NULL,
  warmup_video_id text REFERENCES videos(id) ON DELETE SET NULL,
  main_video_ids_json jsonb NOT NULL,
  cooldown_video_id text REFERENCES videos(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending',
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id text PRIMARY KEY,
  local_date date NOT NULL,
  started_at timestamptz,
  source text NOT NULL,
  category text NOT NULL,
  duration_sec integer NOT NULL,
  rpe integer,
  session_id text REFERENCES workout_sessions(id) ON DELETE SET NULL,
  garmin_activity_id text UNIQUE,
  avg_hr integer,
  calories integer,
  trainer_note text
);

CREATE TABLE IF NOT EXISTS app_state (
  id integer PRIMARY KEY DEFAULT 1,
  ramp_mode_enabled boolean NOT NULL DEFAULT true,
  ramp_completed_mornings integer NOT NULL DEFAULT 0,
  deferred_to_evening_date date,
  rest_day_date date,
  current_streak integer NOT NULL DEFAULT 0,
  longest_streak integer NOT NULL DEFAULT 0,
  streak_freezes integer NOT NULL DEFAULT 0,
  last_active_date date,
  weekly_intensity_mins integer NOT NULL DEFAULT 0,
  weekly_strength_count integer NOT NULL DEFAULT 0,
  garmin_status text NOT NULL DEFAULT 'unconfigured',
  garmin_needs_reauth_alerted_at timestamptz,
  last_garmin_sync_at timestamptz,
  last_overnight_sleep_hours real,
  last_overnight_hrv real,
  baseline_hrv real,
  athlete_profile_json jsonb
);

CREATE TABLE IF NOT EXISTS garmin_credentials (
  id integer PRIMARY KEY DEFAULT 1,
  encrypted_tokens text NOT NULL,
  iv text NOT NULL,
  auth_tag text NOT NULL,
  garmin_email text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS baseline_snapshots (
  id text PRIMARY KEY,
  captured_at date NOT NULL,
  weight_lbs real,
  vo2_max real,
  resting_hr integer,
  avg_weekly_intensity_mins integer,
  benchmarks_json jsonb
);
`;

describe("Garmin deduplication and re-auth alerting (PGlite Postgres)", () => {
  let client: PGlite;
  let db: PathFitDb;

  const localDate = "2026-12-18"; // Friday within week starting Mon 2026-12-14
  const syncNow = new Date("2026-12-18T17:00:00Z");

  beforeEach(async () => {
    client = new PGlite();
    await client.exec(SCHEMA_DDL);
    db = drizzle(client, { schema }) as unknown as PathFitDb;
    setDbOverrideForTests(db);
  });

  afterEach(async () => {
    setDbOverrideForTests(null);
    await client.close();
  });

  it("merges overlapping Garmin activity within ±45 min into existing YouTube session without double-counting", async () => {
    await db.insert(schema.workoutSessions).values({
      id: "sess-1",
      scheduledDate: localDate,
      skillUsed: "morning-strength",
      mainVideoIdsJson: ["vid-1"],
      status: "completed",
      completedAt: new Date("2026-12-18T12:25:00Z"),
    });

    await db.insert(schema.activityLogs).values({
      id: "log-yt-1",
      localDate,
      startedAt: new Date("2026-12-18T12:00:00Z"),
      source: "youtube",
      category: "strength",
      durationSec: 1500,
      rpe: 7,
      sessionId: "sess-1",
      trainerNote: "Felt steady",
    });

    const result = await ingestGarminPayload(
      db,
      {
        localDate,
        sleepHours: 7.4,
        hrv: 61,
        baselineHrv: 60,
        weeklyIntensityMins: 85,
        activities: [
          {
            garminActivityId: "g-overlap-1",
            localDate,
            startedAt: "2026-12-18T12:30:00Z", // +30m within ±45m
            category: "strength",
            durationSec: 1800,
            avgHr: 142,
            calories: 310,
            name: "Indoor Strength",
          },
        ],
      },
      { now: syncNow }
    );

    expect(result.status).toBe("connected");
    expect(result.mergedCount).toBe(1);
    expect(result.insertedCount).toBe(0);
    expect(result.skippedDuplicateCount).toBe(0);
    expect(result.weeklyStrengthCount).toBe(1);
    expect(result.weeklyIntensityMins).toBe(85);

    const logs = await db.select().from(schema.activityLogs);
    expect(logs).toHaveLength(1);
    expect(logs[0].id).toBe("log-yt-1");
    expect(logs[0].source).toBe("youtube");
    expect(logs[0].sessionId).toBe("sess-1");
    expect(logs[0].garminActivityId).toBe("g-overlap-1");
    expect(logs[0].avgHr).toBe(142);
    expect(logs[0].calories).toBe(310);
    expect(logs[0].durationSec).toBe(1800);

    const [state] = await db
      .select()
      .from(schema.appState)
      .where(eq(schema.appState.id, 1));
    expect(state.weeklyStrengthCount).toBe(1);
    expect(state.garminStatus).toBe("connected");
    expect(state.lastOvernightSleepHours).toBeCloseTo(7.4);
    expect(state.lastOvernightHrv).toBe(61);
  });

  it("inserts standalone Garmin activity outside ±45 min and increments streak when >= 15 min", async () => {
    await db.insert(schema.appState).values({
      id: 1,
      currentStreak: 3,
      longestStreak: 5,
      lastActiveDate: "2026-12-17",
      weeklyIntensityMins: 40,
      weeklyStrengthCount: 0,
    });

    await db.insert(schema.activityLogs).values({
      id: "log-yt-morning",
      localDate,
      startedAt: new Date("2026-12-18T12:00:00Z"),
      source: "youtube",
      category: "mobility",
      durationSec: 600,
      sessionId: null,
    });

    const result = await ingestGarminPayload(
      db,
      {
        localDate,
        weeklyIntensityMins: 90,
        activities: [
          {
            garminActivityId: "g-run-1",
            localDate,
            startedAt: "2026-12-18T14:00:00Z", // +120m outside ±45m
            category: "cardio",
            durationSec: 1200, // 20 min >= 15 min
            avgHr: 158,
            calories: 280,
            name: "Easy Run",
          },
        ],
      },
      { now: syncNow }
    );

    expect(result.insertedCount).toBe(1);
    expect(result.mergedCount).toBe(0);
    expect(result.currentStreak).toBe(4);

    const logs = await db.select().from(schema.activityLogs);
    expect(logs).toHaveLength(2);
    const garminRow = logs.find((r) => r.garminActivityId === "g-run-1");
    expect(garminRow).toBeDefined();
    expect(garminRow?.source).toBe("garmin");
    expect(garminRow?.category).toBe("cardio");

    const [state] = await db
      .select()
      .from(schema.appState)
      .where(eq(schema.appState.id, 1));
    expect(state.currentStreak).toBe(4);
    expect(state.longestStreak).toBe(5);
    expect(state.lastActiveDate).toBe(localDate);
  });

  it("does not increment streak for standalone activity under 15 min with no completed session", async () => {
    await db.insert(schema.appState).values({
      id: 1,
      currentStreak: 2,
      longestStreak: 2,
      lastActiveDate: "2026-12-17",
    });

    const result = await ingestGarminPayload(
      db,
      {
        localDate,
        activities: [
          {
            garminActivityId: "g-short-walk",
            localDate,
            startedAt: "2026-12-18T15:00:00Z",
            category: "other",
            durationSec: 600, // 10 min < 15 min
          },
        ],
      },
      { now: syncNow }
    );

    expect(result.insertedCount).toBe(1);
    expect(result.currentStreak).toBe(2);

    const [state] = await db
      .select()
      .from(schema.appState)
      .where(eq(schema.appState.id, 1));
    expect(state.lastActiveDate).toBe("2026-12-17");
  });

  it("handles repeated syncs of the same garminActivityId idempotently", async () => {
    const payload = {
      localDate,
      weeklyIntensityMins: 60,
      activities: [
        {
          garminActivityId: "g-dup-42",
          localDate,
          startedAt: "2026-12-18T13:00:00Z",
          category: "strength" as const,
          durationSec: 1800,
          avgHr: 138,
          calories: 250,
          name: "Kettlebell Circuit",
        },
      ],
    };

    const first = await ingestGarminPayload(db, payload, { now: syncNow });
    expect(first.insertedCount).toBe(1);
    expect(first.skippedDuplicateCount).toBe(0);
    expect(first.weeklyStrengthCount).toBe(1);

    const second = await ingestGarminPayload(db, payload, {
      now: new Date("2026-12-18T17:15:00Z"),
    });
    expect(second.insertedCount).toBe(0);
    expect(second.mergedCount).toBe(0);
    expect(second.skippedDuplicateCount).toBe(1);
    expect(second.weeklyStrengthCount).toBe(1);

    const logs = await db.select().from(schema.activityLogs);
    expect(logs).toHaveLength(1);
  });

  it("persists rotated encrypted tokens during daily sync", async () => {
    const prevKey = process.env.GARMIN_TOKEN_ENCRYPTION_KEY;
    const testKey = randomBytes(32).toString("base64");
    process.env.GARMIN_TOKEN_ENCRYPTION_KEY = testKey;

    try {
      const oldEncrypted = encryptJson({ di_token: "old-token" }, testKey);
      const rotatedEncrypted = encryptJson({ di_token: "new-token" }, testKey);

      await db.insert(schema.garminCredentials).values({
        id: 1,
        encryptedTokens: oldEncrypted.ciphertext,
        iv: oldEncrypted.iv,
        authTag: oldEncrypted.authTag,
        garminEmail: "owner@example.com",
      });

      await ingestGarminPayload(
        db,
        {
          localDate,
          rotatedEncryptedTokens: rotatedEncrypted,
        },
        { now: syncNow }
      );

      const [cred] = await db
        .select()
        .from(schema.garminCredentials)
        .where(eq(schema.garminCredentials.id, 1));
      expect(cred.encryptedTokens).toBe(rotatedEncrypted.ciphertext);
      expect(cred.iv).toBe(rotatedEncrypted.iv);
      expect(cred.authTag).toBe(rotatedEncrypted.authTag);
    } finally {
      if (prevKey === undefined) {
        delete process.env.GARMIN_TOKEN_ENCRYPTION_KEY;
      } else {
        process.env.GARMIN_TOKEN_ENCRYPTION_KEY = prevKey;
      }
    }
  });

  it("flips garminStatus to needs_reauth and enforces 24h alert cooldown", async () => {
    const t0 = new Date("2026-12-18T17:30:00Z");
    const first = await markGarminNeedsReauth(db, t0);
    expect(first.shouldAlert).toBe(true);

    const [stateAfterFirst] = await db
      .select()
      .from(schema.appState)
      .where(eq(schema.appState.id, 1));
    expect(stateAfterFirst.garminStatus).toBe("needs_reauth");
    expect(stateAfterFirst.garminNeedsReauthAlertedAt?.toISOString()).toBe(
      t0.toISOString()
    );

    // 1 hour later: still within 24h cooldown
    const second = await markGarminNeedsReauth(
      db,
      new Date(t0.getTime() + 60 * 60 * 1000)
    );
    expect(second.shouldAlert).toBe(false);

    // 24h + 1 min later: cooldown expired, alert again
    const tAfterCooldown = new Date(t0.getTime() + 24 * 60 * 60 * 1000 + 60_000);
    const third = await markGarminNeedsReauth(db, tAfterCooldown);
    expect(third.shouldAlert).toBe(true);

    // Subsequent successful ingest clears needs_reauth and cooldown timestamp
    await ingestGarminPayload(db, { localDate }, { now: tAfterCooldown });
    const [recovered] = await db
      .select()
      .from(schema.appState)
      .where(eq(schema.appState.id, 1));
    expect(recovered.garminStatus).toBe("connected");
    expect(recovered.garminNeedsReauthAlertedAt).toBeNull();
  });
});
