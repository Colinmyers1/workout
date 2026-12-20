import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

export interface AthleteProfile {
  name?: string;
  goalsSummary?: string;
  preferredStartTimeEt?: string;
  targetWeeklyIntensityMins?: number;
  targetWeeklyStrengthCount?: number;
  availableEquipment?: string[];
  injuriesOrNotes?: string;
}

export const baselineSnapshots = pgTable("baseline_snapshots", {
  id: text("id").primaryKey(),
  capturedAt: date("captured_at", { mode: "string" }).notNull(),
  weightLbs: real("weight_lbs"),
  vo2Max: real("vo2_max"),
  restingHr: integer("resting_hr"),
  avgWeeklyIntensityMins: integer("avg_weekly_intensity_mins"),
  benchmarksJson: jsonb("benchmarks_json").$type<Record<string, unknown>>(),
});

export const objectives = pgTable("objectives", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  startDate: date("start_date", { mode: "string" }).notNull(),
  targetDate: date("target_date", { mode: "string" }).notNull(),
  status: text("status")
    .$type<"active" | "achieved" | "archived">()
    .notNull()
    .default("active"),
});

export const keyResults = pgTable("key_results", {
  id: text("id").primaryKey(),
  objectiveId: text("objective_id")
    .notNull()
    .references(() => objectives.id, { onDelete: "cascade" }),
  metricType: text("metric_type")
    .$type<
      | "weight"
      | "strength_weight"
      | "reps"
      | "pace_sec"
      | "who_minutes"
      | "streak_days"
    >()
    .notNull(),
  label: text("label").notNull(),
  baselineValue: real("baseline_value").notNull(),
  currentValue: real("current_value").notNull(),
  targetValue: real("target_value").notNull(),
  unit: text("unit").notNull(),
  source: text("source").$type<"garmin" | "benchmark" | "manual">().notNull(),
});

export const benchmarks = pgTable("benchmarks", {
  id: text("id").primaryKey(),
  recordedAt: date("recorded_at", { mode: "string" }).notNull(),
  category: text("category")
    .$type<"strength" | "cardio" | "bodyweight">()
    .notNull(),
  exerciseName: text("exercise_name").notNull(),
  metricValue: real("metric_value").notNull(),
  reps: integer("reps"),
  rpe: integer("rpe"),
  source: text("source").$type<"garmin" | "chat" | "player">().notNull(),
});

export const youtubeChannels = pgTable("youtube_channels", {
  id: text("id").primaryKey(),
  channelId: text("channel_id").notNull().unique(),
  channelName: text("channel_name").notNull(),
  defaultBucket: text("default_bucket")
    .$type<
      | "strength"
      | "cardio"
      | "mobility"
      | "core"
      | "streak_saver"
      | "warmup"
      | "cooldown"
    >()
    .notNull(),
  enabled: boolean("enabled").notNull().default(true),
  lastRefreshedAt: timestamp("last_refreshed_at", { withTimezone: true }),
});

export const videos = pgTable("videos", {
  id: text("id").primaryKey(),
  youtubeId: text("youtube_id").notNull().unique(),
  channelName: text("channel_name").notNull(),
  title: text("title").notNull(),
  bucket: text("bucket")
    .$type<
      | "strength"
      | "cardio"
      | "mobility"
      | "core"
      | "streak_saver"
      | "warmup"
      | "cooldown"
    >()
    .notNull(),
  difficultyTier: integer("difficulty_tier").notNull().default(1),
  durationSec: integer("duration_sec").notNull(),
  lastPlayedAt: timestamp("last_played_at", { withTimezone: true }),
});

export const workoutSessions = pgTable("workout_sessions", {
  id: text("id").primaryKey(),
  scheduledDate: date("scheduled_date", { mode: "string" }).notNull(),
  skillUsed: text("skill_used").notNull(),
  warmupVideoId: text("warmup_video_id").references(() => videos.id, {
    onDelete: "set null",
  }),
  mainVideoIdsJson: jsonb("main_video_ids_json").$type<string[]>().notNull(),
  cooldownVideoId: text("cooldown_video_id").references(() => videos.id, {
    onDelete: "set null",
  }),
  status: text("status")
    .$type<"pending" | "completed" | "skipped" | "deferred_evening">()
    .notNull()
    .default("pending"),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const activityLogs = pgTable("activity_logs", {
  id: text("id").primaryKey(),
  localDate: date("local_date", { mode: "string" }).notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  source: text("source").$type<"youtube" | "garmin" | "manual">().notNull(),
  category: text("category")
    .$type<"strength" | "cardio" | "mobility" | "other">()
    .notNull(),
  durationSec: integer("duration_sec").notNull(),
  rpe: integer("rpe"),
  sessionId: text("session_id").references(() => workoutSessions.id, {
    onDelete: "set null",
  }),
  garminActivityId: text("garmin_activity_id").unique(),
  avgHr: integer("avg_hr"),
  calories: integer("calories"),
  trainerNote: text("trainer_note"),
});

export const appState = pgTable("app_state", {
  id: integer("id").primaryKey().default(1),
  rampModeEnabled: boolean("ramp_mode_enabled").notNull().default(true),
  rampCompletedMornings: integer("ramp_completed_mornings").notNull().default(0),
  deferredToEveningDate: date("deferred_to_evening_date", { mode: "string" }),
  restDayDate: date("rest_day_date", { mode: "string" }),
  currentStreak: integer("current_streak").notNull().default(0),
  longestStreak: integer("longest_streak").notNull().default(0),
  streakFreezes: integer("streak_freezes").notNull().default(0),
  lastActiveDate: date("last_active_date", { mode: "string" }),
  weeklyIntensityMins: integer("weekly_intensity_mins").notNull().default(0),
  weeklyStrengthCount: integer("weekly_strength_count").notNull().default(0),
  garminStatus: text("garmin_status")
    .$type<"connected" | "needs_reauth" | "unconfigured">()
    .notNull()
    .default("unconfigured"),
  garminNeedsReauthAlertedAt: timestamp("garmin_needs_reauth_alerted_at", {
    withTimezone: true,
  }),
  lastGarminSyncAt: timestamp("last_garmin_sync_at", { withTimezone: true }),
  lastOvernightSleepHours: real("last_overnight_sleep_hours"),
  lastOvernightHrv: real("last_overnight_hrv"),
  baselineHrv: real("baseline_hrv"),
  athleteProfileJson: jsonb("athlete_profile_json").$type<AthleteProfile>(),
});

export const garminCredentials = pgTable("garmin_credentials", {
  id: integer("id").primaryKey().default(1),
  encryptedTokens: text("encrypted_tokens").notNull(),
  iv: text("iv").notNull(),
  authTag: text("auth_tag").notNull(),
  garminEmail: text("garmin_email"),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// Better Auth tables (PostgreSQL / Drizzle adapter, verified against better-auth@1.7.31)
export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("session_user_id_idx").on(table.userId)]
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", {
      withTimezone: true,
    }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
      withTimezone: true,
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("account_user_id_idx").on(table.userId)]
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)]
);

export const schema = {
  baselineSnapshots,
  objectives,
  keyResults,
  benchmarks,
  youtubeChannels,
  videos,
  workoutSessions,
  activityLogs,
  appState,
  garminCredentials,
  user,
  session,
  account,
  verification,
};
