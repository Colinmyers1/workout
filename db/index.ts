import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import {
  drizzle,
  type BetterSQLite3Database,
} from "drizzle-orm/better-sqlite3";
import { getPathFitDbPath } from "../lib/env";
import * as schema from "./schema";

export type PathFitDb = BetterSQLite3Database<typeof schema>;

let cachedDb: PathFitDb | null = null;
let cachedSqlite: Database.Database | null = null;
let testDbOverride: PathFitDb | null = null;
let testSqliteOverride: Database.Database | null = null;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS baseline_snapshots (
  id text PRIMARY KEY NOT NULL,
  captured_at text NOT NULL CHECK (captured_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  weight_lbs real CHECK (weight_lbs IS NULL OR (weight_lbs >= 50 AND weight_lbs <= 500)),
  vo2_max real CHECK (vo2_max IS NULL OR (vo2_max >= 10 AND vo2_max <= 100)),
  resting_hr integer CHECK (resting_hr IS NULL OR (resting_hr >= 25 AND resting_hr <= 160)),
  avg_weekly_intensity_mins integer CHECK (avg_weekly_intensity_mins IS NULL OR (avg_weekly_intensity_mins >= 0 AND avg_weekly_intensity_mins <= 10080)),
  benchmarks_json text CHECK (benchmarks_json IS NULL OR length(benchmarks_json) <= 16384)
);
CREATE INDEX IF NOT EXISTS baseline_snapshots_captured_at_idx ON baseline_snapshots (captured_at);

CREATE TABLE IF NOT EXISTS objectives (
  id text PRIMARY KEY NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  start_date text NOT NULL CHECK (start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  target_date text NOT NULL CHECK (target_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'achieved', 'archived')),
  CHECK (target_date >= start_date)
);
CREATE INDEX IF NOT EXISTS objectives_status_idx ON objectives (status);

CREATE TABLE IF NOT EXISTS key_results (
  id text PRIMARY KEY NOT NULL,
  objective_id text NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
  metric_type text NOT NULL CHECK (metric_type IN ('weight', 'strength_weight', 'reps', 'pace_sec', 'who_minutes', 'streak_days')),
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  baseline_value real NOT NULL,
  current_value real NOT NULL,
  target_value real NOT NULL,
  unit text NOT NULL CHECK (length(unit) BETWEEN 1 AND 32),
  source text NOT NULL CHECK (source IN ('garmin', 'benchmark', 'manual'))
);
CREATE INDEX IF NOT EXISTS key_results_objective_id_idx ON key_results (objective_id);

CREATE TABLE IF NOT EXISTS benchmarks (
  id text PRIMARY KEY NOT NULL,
  recorded_at text NOT NULL CHECK (recorded_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  category text NOT NULL CHECK (category IN ('strength', 'cardio', 'bodyweight')),
  exercise_name text NOT NULL CHECK (length(exercise_name) BETWEEN 1 AND 120),
  metric_value real NOT NULL CHECK (metric_value > 0 AND metric_value <= 10000),
  reps integer CHECK (reps IS NULL OR (reps >= 0 AND reps <= 500)),
  rpe integer CHECK (rpe IS NULL OR (rpe BETWEEN 1 AND 10)),
  source text NOT NULL CHECK (source IN ('garmin', 'chat', 'player'))
);
CREATE INDEX IF NOT EXISTS benchmarks_recorded_at_idx ON benchmarks (recorded_at);
CREATE INDEX IF NOT EXISTS benchmarks_cat_ex_date_idx ON benchmarks (category, exercise_name, recorded_at);

CREATE TABLE IF NOT EXISTS youtube_channels (
  id text PRIMARY KEY NOT NULL,
  channel_id text NOT NULL UNIQUE,
  channel_name text NOT NULL CHECK (length(channel_name) BETWEEN 1 AND 120),
  default_bucket text NOT NULL CHECK (default_bucket IN ('strength', 'cardio', 'mobility', 'core', 'streak_saver', 'warmup', 'cooldown')),
  enabled integer NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_refreshed_at integer
);

CREATE TABLE IF NOT EXISTS videos (
  id text PRIMARY KEY NOT NULL,
  youtube_id text NOT NULL UNIQUE,
  channel_name text NOT NULL,
  title text NOT NULL,
  bucket text NOT NULL CHECK (bucket IN ('strength', 'cardio', 'mobility', 'core', 'streak_saver', 'warmup', 'cooldown')),
  difficulty_tier integer NOT NULL DEFAULT 1 CHECK (difficulty_tier BETWEEN 1 AND 3),
  duration_sec integer NOT NULL CHECK (duration_sec > 0 AND duration_sec <= 14400),
  last_played_at integer
);
CREATE INDEX IF NOT EXISTS videos_bucket_idx ON videos (bucket);
CREATE INDEX IF NOT EXISTS videos_bucket_tier_idx ON videos (bucket, difficulty_tier);

CREATE TABLE IF NOT EXISTS workout_sessions (
  id text PRIMARY KEY NOT NULL,
  scheduled_date text NOT NULL CHECK (scheduled_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  slot text CHECK (slot IS NULL OR slot IN ('morning', 'evening', 'last_call', 'manual', 'chat')),
  skill_used text NOT NULL CHECK (length(skill_used) BETWEEN 1 AND 80),
  warmup_video_id text REFERENCES videos(id) ON DELETE SET NULL,
  main_video_ids_json text NOT NULL,
  cooldown_video_id text REFERENCES videos(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'skipped', 'deferred_evening')),
  completed_at integer,
  created_at integer NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX IF NOT EXISTS workout_sessions_scheduled_date_idx ON workout_sessions (scheduled_date, created_at);

CREATE TABLE IF NOT EXISTS activity_logs (
  id text PRIMARY KEY NOT NULL,
  local_date text NOT NULL CHECK (local_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  started_at integer,
  source text NOT NULL CHECK (source IN ('youtube', 'garmin', 'manual')),
  category text NOT NULL CHECK (category IN ('strength', 'cardio', 'mobility', 'other')),
  duration_sec integer NOT NULL CHECK (duration_sec >= 0 AND duration_sec <= 86400),
  rpe integer CHECK (rpe IS NULL OR (rpe BETWEEN 1 AND 10)),
  session_id text REFERENCES workout_sessions(id) ON DELETE SET NULL,
  garmin_activity_id text UNIQUE,
  avg_hr integer CHECK (avg_hr IS NULL OR (avg_hr BETWEEN 25 AND 260)),
  calories integer CHECK (calories IS NULL OR (calories BETWEEN 0 AND 20000)),
  trainer_note text CHECK (trainer_note IS NULL OR length(trainer_note) <= 1000)
);
CREATE INDEX IF NOT EXISTS activity_logs_local_date_idx ON activity_logs (local_date);
CREATE INDEX IF NOT EXISTS activity_logs_category_date_idx ON activity_logs (category, local_date);

CREATE TABLE IF NOT EXISTS app_state (
  id integer PRIMARY KEY NOT NULL DEFAULT 1 CHECK (id = 1),
  ramp_mode_enabled integer NOT NULL DEFAULT 1 CHECK (ramp_mode_enabled IN (0, 1)),
  ramp_completed_mornings integer NOT NULL DEFAULT 0 CHECK (ramp_completed_mornings >= 0),
  deferred_to_evening_date text CHECK (deferred_to_evening_date IS NULL OR deferred_to_evening_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  rest_day_date text CHECK (rest_day_date IS NULL OR rest_day_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  current_streak integer NOT NULL DEFAULT 0 CHECK (current_streak >= 0),
  longest_streak integer NOT NULL DEFAULT 0 CHECK (longest_streak >= 0),
  streak_freezes integer NOT NULL DEFAULT 0 CHECK (streak_freezes BETWEEN 0 AND 2),
  last_active_date text CHECK (last_active_date IS NULL OR last_active_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  weekly_intensity_mins integer NOT NULL DEFAULT 0 CHECK (weekly_intensity_mins BETWEEN 0 AND 10080),
  weekly_strength_count integer NOT NULL DEFAULT 0 CHECK (weekly_strength_count BETWEEN 0 AND 50),
  garmin_status text NOT NULL DEFAULT 'unconfigured' CHECK (garmin_status IN ('connected', 'needs_reauth', 'unconfigured')),
  garmin_needs_reauth_alerted_at integer,
  garmin_key_expiry_alerted_date text CHECK (garmin_key_expiry_alerted_date IS NULL OR garmin_key_expiry_alerted_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  last_garmin_sync_at integer,
  last_overnight_sleep_hours real CHECK (last_overnight_sleep_hours IS NULL OR (last_overnight_sleep_hours >= 0 AND last_overnight_sleep_hours <= 24)),
  last_overnight_hrv real CHECK (last_overnight_hrv IS NULL OR (last_overnight_hrv >= 0 AND last_overnight_hrv <= 400)),
  baseline_hrv real CHECK (baseline_hrv IS NULL OR (baseline_hrv >= 15 AND baseline_hrv <= 200)),
  athlete_profile_json text CHECK (athlete_profile_json IS NULL OR length(athlete_profile_json) <= 8192)
);

CREATE TABLE IF NOT EXISTS schedule_runs (
  schedule_id text NOT NULL CHECK (schedule_id IN ('night_prep', 'morning_dispatch', 'five_min_nudge', 'daytime_sweep', 'evening_retry', 'last_call', 'sunday_review', 'garmin_key_expiry')),
  local_date text NOT NULL CHECK (local_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  status text NOT NULL CHECK (status IN ('running', 'completed', 'skipped', 'failed')),
  session_id text REFERENCES workout_sessions(id) ON DELETE SET NULL,
  secondary_session_id text REFERENCES workout_sessions(id) ON DELETE SET NULL,
  notified_at integer,
  error_code text CHECK (error_code IS NULL OR length(error_code) <= 80),
  created_at integer NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at integer NOT NULL DEFAULT (unixepoch() * 1000),
  PRIMARY KEY (schedule_id, local_date)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id text PRIMARY KEY NOT NULL,
  conversation_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL CHECK (length(content) <= 8000),
  proposed_action_json text CHECK (proposed_action_json IS NULL OR length(proposed_action_json) <= 8192),
  action_status text NOT NULL DEFAULT 'none' CHECK (action_status IN ('none', 'pending', 'confirmed', 'rejected')),
  created_at integer NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX IF NOT EXISTS chat_messages_conv_created_idx ON chat_messages (conversation_id, created_at);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id text PRIMARY KEY NOT NULL,
  endpoint text NOT NULL UNIQUE CHECK (endpoint LIKE 'https://%'),
  p256dh text NOT NULL,
  auth text NOT NULL,
  created_at integer NOT NULL DEFAULT (unixepoch() * 1000),
  last_success_at integer
);
`;

function applyPragmas(sqlite: Database.Database): void {
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("synchronous = FULL");
  sqlite.pragma("trusted_schema = OFF");
}

/**
 * Idempotently creates all 12 PathFit SQLite tables, CHECK constraints, and indexes.
 * Shared between production startup and unit/integration tests.
 */
export function initDatabaseSchema(sqlite: Database.Database): void {
  applyPragmas(sqlite);
  sqlite.exec(SCHEMA_SQL);
}

/**
 * Overrides the Drizzle database instance (and optional raw sqlite handle) during tests.
 * Pass `null` to clear the override.
 */
export function setDbOverrideForTests(
  db: PathFitDb | null,
  sqlite?: Database.Database | null
): void {
  testDbOverride = db;
  testSqliteOverride = sqlite ?? null;
}

export function getSqliteForInternalUse(): Database.Database | null {
  return testSqliteOverride ?? cachedSqlite;
}

export function closeCachedDbForTests(): void {
  if (cachedSqlite) {
    cachedSqlite.close();
  }
  cachedSqlite = null;
  cachedDb = null;
}

/**
 * Lazily opens the local SQLite database with restrictive permissions (dir 0o700, file 0o600),
 * hardened PRAGMAs, and idempotent schema initialization.
 */
export function getDb(): PathFitDb {
  if (testDbOverride) {
    return testDbOverride;
  }
  if (cachedDb) {
    return cachedDb;
  }

  const dbPath = getPathFitDbPath();
  const isMemory = dbPath === ":memory:";

  if (!isMemory) {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }

  const sqlite = new Database(dbPath);
  if (!isMemory) {
    try {
      fs.chmodSync(dbPath, 0o600);
    } catch {
      // Ignore chmod errors only if filesystem does not support POSIX modes
    }
  }

  initDatabaseSchema(sqlite);

  cachedSqlite = sqlite;
  cachedDb = drizzle(sqlite, { schema });
  return cachedDb;
}

/**
 * Ensures the singleton app_state row (id = 1) exists and returns it synchronously.
 * Compatible with both synchronous better-sqlite3 transactions and async callers using `await`.
 */
export function ensureAppStateRow(
  db: PathFitDb = getDb()
): typeof schema.appState.$inferSelect {
  const existing = db
    .select()
    .from(schema.appState)
    .where(eq(schema.appState.id, 1))
    .get();

  if (existing) {
    return existing;
  }

  db.insert(schema.appState)
    .values({ id: 1 })
    .onConflictDoNothing({ target: schema.appState.id })
    .run();

  const row = db
    .select()
    .from(schema.appState)
    .where(eq(schema.appState.id, 1))
    .get();

  if (!row) {
    throw new Error("Failed to initialize singleton app_state row");
  }
  return row;
}
