import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS baseline_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  captured_at TEXT NOT NULL CHECK (captured_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  weight_lbs REAL CHECK (weight_lbs IS NULL OR (weight_lbs >= 50 AND weight_lbs <= 500)),
  vo2_max REAL CHECK (vo2_max IS NULL OR (vo2_max >= 10 AND vo2_max <= 100)),
  resting_hr INTEGER CHECK (resting_hr IS NULL OR (resting_hr >= 25 AND resting_hr <= 160)),
  avg_weekly_intensity_mins INTEGER CHECK (avg_weekly_intensity_mins IS NULL OR (avg_weekly_intensity_mins >= 0 AND avg_weekly_intensity_mins <= 10080)),
  benchmarks_json TEXT CHECK (benchmarks_json IS NULL OR length(benchmarks_json) <= 16384)
);
CREATE INDEX IF NOT EXISTS baseline_snapshots_captured_at_idx ON baseline_snapshots(captured_at);

CREATE TABLE IF NOT EXISTS objectives (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  start_date TEXT NOT NULL CHECK (start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  target_date TEXT NOT NULL CHECK (target_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND target_date >= start_date),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'achieved', 'archived'))
);
CREATE INDEX IF NOT EXISTS objectives_status_idx ON objectives(status);

CREATE TABLE IF NOT EXISTS key_results (
  id TEXT PRIMARY KEY NOT NULL,
  objective_id TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
  metric_type TEXT NOT NULL CHECK (metric_type IN ('weight', 'strength_weight', 'reps', 'pace_sec', 'who_minutes', 'streak_days')),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  baseline_value REAL NOT NULL,
  current_value REAL NOT NULL,
  target_value REAL NOT NULL,
  unit TEXT NOT NULL CHECK (length(unit) BETWEEN 1 AND 32),
  source TEXT NOT NULL CHECK (source IN ('garmin', 'benchmark', 'manual'))
);
CREATE INDEX IF NOT EXISTS key_results_objective_id_idx ON key_results(objective_id);

CREATE TABLE IF NOT EXISTS benchmarks (
  id TEXT PRIMARY KEY NOT NULL,
  recorded_at TEXT NOT NULL CHECK (recorded_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  category TEXT NOT NULL CHECK (category IN ('strength', 'cardio', 'bodyweight')),
  exercise_name TEXT NOT NULL CHECK (length(exercise_name) BETWEEN 1 AND 120),
  metric_value REAL NOT NULL CHECK (metric_value > 0 AND metric_value <= 10000),
  reps INTEGER CHECK (reps IS NULL OR (reps >= 0 AND reps <= 500)),
  rpe INTEGER CHECK (rpe IS NULL OR (rpe BETWEEN 1 AND 10)),
  source TEXT NOT NULL CHECK (source IN ('garmin', 'chat', 'player'))
);
CREATE INDEX IF NOT EXISTS benchmarks_recorded_at_idx ON benchmarks(recorded_at);

CREATE TABLE IF NOT EXISTS youtube_channels (
  id TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL UNIQUE,
  channel_name TEXT NOT NULL CHECK (length(channel_name) BETWEEN 1 AND 120),
  default_bucket TEXT NOT NULL CHECK (default_bucket IN ('strength', 'cardio', 'mobility', 'core', 'streak_saver', 'warmup', 'cooldown')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_refreshed_at INTEGER
);

CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY NOT NULL,
  youtube_id TEXT NOT NULL UNIQUE,
  channel_name TEXT NOT NULL,
  title TEXT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('strength', 'cardio', 'mobility', 'core', 'streak_saver', 'warmup', 'cooldown')),
  difficulty_tier INTEGER NOT NULL DEFAULT 1 CHECK (difficulty_tier BETWEEN 1 AND 3),
  duration_sec INTEGER NOT NULL CHECK (duration_sec > 0 AND duration_sec <= 14400),
  last_played_at INTEGER
);
CREATE INDEX IF NOT EXISTS videos_bucket_idx ON videos(bucket);

CREATE TABLE IF NOT EXISTS workout_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  scheduled_date TEXT NOT NULL CHECK (scheduled_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  slot TEXT CHECK (slot IS NULL OR slot IN ('morning', 'evening', 'last_call', 'manual', 'chat')),
  skill_used TEXT NOT NULL CHECK (length(skill_used) BETWEEN 1 AND 80),
  warmup_video_id TEXT REFERENCES videos(id) ON DELETE SET NULL,
  main_video_ids_json TEXT NOT NULL,
  cooldown_video_id TEXT REFERENCES videos(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'skipped', 'deferred_evening')),
  completed_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);
CREATE INDEX IF NOT EXISTS workout_sessions_scheduled_date_idx ON workout_sessions(scheduled_date, created_at);

CREATE TABLE IF NOT EXISTS activity_logs (
  id TEXT PRIMARY KEY NOT NULL,
  local_date TEXT NOT NULL CHECK (local_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  started_at INTEGER,
  source TEXT NOT NULL CHECK (source IN ('youtube', 'garmin', 'manual')),
  category TEXT NOT NULL CHECK (category IN ('strength', 'cardio', 'mobility', 'other')),
  duration_sec INTEGER NOT NULL CHECK (duration_sec >= 0 AND duration_sec <= 86400),
  rpe INTEGER CHECK (rpe IS NULL OR (rpe BETWEEN 1 AND 10)),
  session_id TEXT REFERENCES workout_sessions(id) ON DELETE SET NULL,
  garmin_activity_id TEXT UNIQUE,
  avg_hr INTEGER CHECK (avg_hr IS NULL OR (avg_hr BETWEEN 25 AND 260)),
  calories INTEGER CHECK (calories IS NULL OR (calories BETWEEN 0 AND 20000)),
  trainer_note TEXT CHECK (trainer_note IS NULL OR length(trainer_note) <= 1000)
);
CREATE INDEX IF NOT EXISTS activity_logs_local_date_idx ON activity_logs(local_date);
CREATE INDEX IF NOT EXISTS activity_logs_category_date_idx ON activity_logs(category, local_date);

CREATE TABLE IF NOT EXISTS app_state (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  ramp_mode_enabled INTEGER NOT NULL DEFAULT 1 CHECK (ramp_mode_enabled IN (0, 1)),
  ramp_completed_mornings INTEGER NOT NULL DEFAULT 0 CHECK (ramp_completed_mornings >= 0),
  deferred_to_evening_date TEXT CHECK (deferred_to_evening_date IS NULL OR deferred_to_evening_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  rest_day_date TEXT CHECK (rest_day_date IS NULL OR rest_day_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  current_streak INTEGER NOT NULL DEFAULT 0 CHECK (current_streak >= 0),
  longest_streak INTEGER NOT NULL DEFAULT 0 CHECK (longest_streak >= 0),
  streak_freezes INTEGER NOT NULL DEFAULT 0 CHECK (streak_freezes BETWEEN 0 AND 2),
  last_active_date TEXT CHECK (last_active_date IS NULL OR last_active_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  weekly_intensity_mins INTEGER NOT NULL DEFAULT 0 CHECK (weekly_intensity_mins >= 0 AND weekly_intensity_mins <= 10080),
  weekly_strength_count INTEGER NOT NULL DEFAULT 0 CHECK (weekly_strength_count >= 0 AND weekly_strength_count <= 50),
  garmin_status TEXT NOT NULL DEFAULT 'unconfigured' CHECK (garmin_status IN ('connected', 'needs_reauth', 'unconfigured')),
  garmin_needs_reauth_alerted_at INTEGER,
  garmin_key_expiry_alerted_date TEXT CHECK (garmin_key_expiry_alerted_date IS NULL OR garmin_key_expiry_alerted_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  last_garmin_sync_at INTEGER,
  last_overnight_sleep_hours REAL CHECK (last_overnight_sleep_hours IS NULL OR (last_overnight_sleep_hours >= 0 AND last_overnight_sleep_hours <= 24)),
  last_overnight_hrv REAL CHECK (last_overnight_hrv IS NULL OR (last_overnight_hrv >= 0 AND last_overnight_hrv <= 400)),
  baseline_hrv REAL CHECK (baseline_hrv IS NULL OR (baseline_hrv >= 15 AND baseline_hrv <= 200)),
  athlete_profile_json TEXT CHECK (athlete_profile_json IS NULL OR length(athlete_profile_json) <= 8192)
);

CREATE TABLE IF NOT EXISTS schedule_runs (
  schedule_id TEXT NOT NULL CHECK (schedule_id IN ('night_prep', 'morning_dispatch', 'five_min_nudge', 'daytime_sweep', 'evening_retry', 'last_call', 'sunday_review', 'garmin_key_expiry')),
  local_date TEXT NOT NULL CHECK (local_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'skipped', 'failed')),
  session_id TEXT REFERENCES workout_sessions(id) ON DELETE SET NULL,
  secondary_session_id TEXT REFERENCES workout_sessions(id) ON DELETE SET NULL,
  notified_at INTEGER,
  error_code TEXT CHECK (error_code IS NULL OR length(error_code) <= 80),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (schedule_id, local_date)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL CHECK (length(content) <= 8000),
  proposed_action_json TEXT CHECK (proposed_action_json IS NULL OR length(proposed_action_json) <= 8192),
  action_status TEXT NOT NULL DEFAULT 'none' CHECK (action_status IN ('none', 'pending', 'confirmed', 'rejected')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS chat_messages_conv_created_idx ON chat_messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY NOT NULL,
  endpoint TEXT NOT NULL UNIQUE CHECK (endpoint LIKE 'https://%'),
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_success_at INTEGER
);
`;

export interface E2eDbHandle {
  dbPath: string;
  sqlite: Database.Database;
  initSchema(): void;
  ensureAppState(overrides?: Record<string, unknown>): void;
  seedMinimalCatalog(): void;
  getAppState(): Record<string, unknown> | undefined;
  getSessions(): Array<Record<string, unknown>>;
  getActivityLogs(): Array<Record<string, unknown>>;
  getBenchmarks(): Array<Record<string, unknown>>;
  getObjectives(): Array<Record<string, unknown>>;
  getKeyResults(): Array<Record<string, unknown>>;
  getBaselines(): Array<Record<string, unknown>>;
  getChannels(): Array<Record<string, unknown>>;
  getVideos(): Array<Record<string, unknown>>;
  getScheduleRuns(): Array<Record<string, unknown>>;
  getChatMessages(conversationId?: string): Array<Record<string, unknown>>;
  getPushSubscriptions(): Array<Record<string, unknown>>;
  getTableNames(): string[];
  getPragma(name: string): unknown;
  close(): void;
}

export function openE2eDb(
  dbPath: string,
  options: { initSchema?: boolean; ensureAppState?: boolean } = {},
): E2eDbHandle {
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);

  const sqlite = new Database(dbPath);
  fs.chmodSync(dbPath, 0o600);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("synchronous = FULL");
  sqlite.pragma("trusted_schema = OFF");

  const handle: E2eDbHandle = {
    dbPath,
    sqlite,
    initSchema() {
      sqlite.exec(SCHEMA_SQL);
    },
    ensureAppState(overrides = {}) {
      sqlite.prepare("INSERT OR IGNORE INTO app_state (id) VALUES (1)").run();
      const entries = Object.entries(overrides);
      if (entries.length > 0) {
        const sets = entries.map(([col]) => `${col} = ?`).join(", ");
        const vals = entries.map(([, v]) => v);
        sqlite.prepare(`UPDATE app_state SET ${sets} WHERE id = 1`).run(...vals);
      }
    },
    seedMinimalCatalog() {
      const insertChannel = sqlite.prepare(
        `INSERT OR IGNORE INTO youtube_channels (id, channel_id, channel_name, default_bucket, enabled) VALUES (?, ?, ?, ?, ?)`,
      );
      const channels: Array<[string, string, string, string, number]> = [
        ["ch-warmup", "UCWarmupTestChannel00001", "Warmup Coach", "warmup", 1],
        ["ch-cooldown", "UCCooldownTestChannel0002", "Cooldown Coach", "cooldown", 1],
        ["ch-strength", "UCStrengthTestChannel0003", "Strength Coach", "strength", 1],
        ["ch-cardio", "UCCardioTestChannel00004", "Cardio Coach", "cardio", 1],
        ["ch-mobility", "UCMobilityTestChannel0005", "Mobility Coach", "mobility", 1],
        ["ch-core", "UCCoreTestChannel0000006", "Core Coach", "core", 1],
      ];
      for (const ch of channels) insertChannel.run(...ch);

      const insertVideo = sqlite.prepare(
        `INSERT OR IGNORE INTO videos (id, youtube_id, channel_name, title, bucket, difficulty_tier, duration_sec) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const videos: Array<[string, string, string, string, string, number, number]> = [
        ["vid-warmup-1", "wrmUpVid001", "Warmup Coach", "5 Min Joint Prep", "warmup", 1, 300],
        ["vid-warmup-2", "wrmUpVid002", "Warmup Coach", "6 Min Dynamic Warmup", "warmup", 1, 360],
        ["vid-cooldown-1", "cldwnVid001", "Cooldown Coach", "5 Min Downregulate", "cooldown", 1, 300],
        ["vid-cooldown-2", "cldwnVid002", "Cooldown Coach", "6 Min Stretch Reset", "cooldown", 1, 360],
        ["vid-str-1", "strngVid001", "Strength Coach", "15 Min Push Strength", "strength", 1, 900],
        ["vid-str-2", "strngVid002", "Strength Coach", "20 Min Pull Strength", "strength", 2, 1200],
        ["vid-str-3", "strngVid003", "Strength Coach", "25 Min Legs Strength", "strength", 3, 1500],
        ["vid-crd-1", "crdioVid001", "Cardio Coach", "15 Min Zone 2 Walk", "cardio", 1, 900],
        ["vid-crd-2", "crdioVid002", "Cardio Coach", "20 Min HIIT Intervals", "cardio", 2, 1200],
        ["vid-mob-1", "mbltyVid001", "Mobility Coach", "10 Min Gentle Mobility", "mobility", 1, 600],
        ["vid-mob-2", "mbltyVid002", "Mobility Coach", "20 Min Hip & Spine Flow", "mobility", 1, 1200],
        ["vid-core-1", "coreSVid001", "Core Coach", "12 Min Anti-Rotation Core", "core", 1, 720],
        ["vid-saver-1", "saverVid001", "Mobility Coach", "10 Min Streak Saver Reset", "streak_saver", 1, 600],
        ["vid-saver-2", "saverVid002", "Strength Coach", "10 Min Bodyweight Wakeup", "streak_saver", 1, 600],
      ];
      for (const v of videos) insertVideo.run(...v);
    },
    getAppState() {
      return sqlite.prepare("SELECT * FROM app_state WHERE id = 1").get() as
        | Record<string, unknown>
        | undefined;
    },
    getSessions() {
      return sqlite
        .prepare("SELECT * FROM workout_sessions ORDER BY created_at DESC")
        .all() as Array<Record<string, unknown>>;
    },
    getActivityLogs() {
      return sqlite
        .prepare("SELECT * FROM activity_logs ORDER BY local_date DESC")
        .all() as Array<Record<string, unknown>>;
    },
    getBenchmarks() {
      return sqlite
        .prepare("SELECT * FROM benchmarks ORDER BY recorded_at DESC")
        .all() as Array<Record<string, unknown>>;
    },
    getObjectives() {
      return sqlite.prepare("SELECT * FROM objectives").all() as Array<
        Record<string, unknown>
      >;
    },
    getKeyResults() {
      return sqlite.prepare("SELECT * FROM key_results").all() as Array<
        Record<string, unknown>
      >;
    },
    getBaselines() {
      return sqlite
        .prepare("SELECT * FROM baseline_snapshots ORDER BY captured_at DESC")
        .all() as Array<Record<string, unknown>>;
    },
    getChannels() {
      return sqlite.prepare("SELECT * FROM youtube_channels").all() as Array<
        Record<string, unknown>
      >;
    },
    getVideos() {
      return sqlite.prepare("SELECT * FROM videos").all() as Array<
        Record<string, unknown>
      >;
    },
    getScheduleRuns() {
      return sqlite.prepare("SELECT * FROM schedule_runs").all() as Array<
        Record<string, unknown>
      >;
    },
    getChatMessages(conversationId?: string) {
      if (conversationId) {
        return sqlite
          .prepare(
            "SELECT * FROM chat_messages WHERE conversation_id = ? ORDER BY created_at ASC",
          )
          .all(conversationId) as Array<Record<string, unknown>>;
      }
      return sqlite
        .prepare("SELECT * FROM chat_messages ORDER BY created_at ASC")
        .all() as Array<Record<string, unknown>>;
    },
    getPushSubscriptions() {
      return sqlite.prepare("SELECT * FROM push_subscriptions").all() as Array<
        Record<string, unknown>
      >;
    },
    getTableNames() {
      const rows = sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
        )
        .all() as Array<{ name: string }>;
      return rows.map((r) => r.name);
    },
    getPragma(name: string) {
      return sqlite.pragma(name, { simple: true });
    },
    close() {
      sqlite.close();
    },
  };

  if (options.initSchema) {
    handle.initSchema();
  }
  if (options.ensureAppState) {
    handle.initSchema();
    handle.ensureAppState();
  }

  return handle;
}
