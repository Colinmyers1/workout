import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export interface AthleteProfile {
  name?: string;
  goalsSummary?: string;
  preferredStartTimeEt?: string;
  targetWeeklyIntensityMins?: number;
  targetWeeklyStrengthCount?: number;
  availableEquipment?: string[];
  injuriesOrNotes?: string;
}

const ISO_DATE_GLOB = "[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]";

export const baselineSnapshots = sqliteTable(
  "baseline_snapshots",
  {
    id: text("id").primaryKey(),
    capturedAt: text("captured_at").notNull(),
    weightLbs: real("weight_lbs"),
    vo2Max: real("vo2_max"),
    restingHr: integer("resting_hr"),
    avgWeeklyIntensityMins: integer("avg_weekly_intensity_mins"),
    benchmarksJson: text("benchmarks_json", { mode: "json" }).$type<
      Record<string, unknown>
    >(),
  },
  (table) => [
    index("baseline_snapshots_captured_at_idx").on(table.capturedAt),
    check(
      "baseline_snapshots_captured_at_fmt",
      sql`${table.capturedAt} GLOB ${sql.raw(`'${ISO_DATE_GLOB}'`)}`
    ),
    check(
      "baseline_snapshots_weight_range",
      sql`${table.weightLbs} IS NULL OR (${table.weightLbs} >= 50 AND ${table.weightLbs} <= 500)`
    ),
    check(
      "baseline_snapshots_vo2_range",
      sql`${table.vo2Max} IS NULL OR (${table.vo2Max} >= 10 AND ${table.vo2Max} <= 100)`
    ),
    check(
      "baseline_snapshots_rhr_range",
      sql`${table.restingHr} IS NULL OR (${table.restingHr} >= 25 AND ${table.restingHr} <= 160)`
    ),
    check(
      "baseline_snapshots_who_range",
      sql`${table.avgWeeklyIntensityMins} IS NULL OR (${table.avgWeeklyIntensityMins} >= 0 AND ${table.avgWeeklyIntensityMins} <= 10080)`
    ),
    check(
      "baseline_snapshots_benchmarks_len",
      sql`${table.benchmarksJson} IS NULL OR length(${table.benchmarksJson}) <= 16384`
    ),
  ]
);

export const objectives = sqliteTable(
  "objectives",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    startDate: text("start_date").notNull(),
    targetDate: text("target_date").notNull(),
    status: text("status")
      .$type<"active" | "achieved" | "archived">()
      .notNull()
      .default("active"),
  },
  (table) => [
    index("objectives_status_idx").on(table.status),
    check(
      "objectives_title_len",
      sql`length(${table.title}) BETWEEN 1 AND 200`
    ),
    check(
      "objectives_start_date_fmt",
      sql`${table.startDate} GLOB ${sql.raw(`'${ISO_DATE_GLOB}'`)}`
    ),
    check(
      "objectives_target_date_fmt",
      sql`${table.targetDate} GLOB ${sql.raw(`'${ISO_DATE_GLOB}'`)}`
    ),
    check(
      "objectives_date_order",
      sql`${table.targetDate} >= ${table.startDate}`
    ),
    check(
      "objectives_status_enum",
      sql`${table.status} IN ('active', 'achieved', 'archived')`
    ),
  ]
);

export const keyResults = sqliteTable(
  "key_results",
  {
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
  },
  (table) => [
    index("key_results_objective_id_idx").on(table.objectiveId),
    check(
      "key_results_metric_type_enum",
      sql`${table.metricType} IN ('weight', 'strength_weight', 'reps', 'pace_sec', 'who_minutes', 'streak_days')`
    ),
    check(
      "key_results_label_len",
      sql`length(${table.label}) BETWEEN 1 AND 200`
    ),
    check(
      "key_results_unit_len",
      sql`length(${table.unit}) BETWEEN 1 AND 32`
    ),
    check(
      "key_results_source_enum",
      sql`${table.source} IN ('garmin', 'benchmark', 'manual')`
    ),
  ]
);

export const benchmarks = sqliteTable(
  "benchmarks",
  {
    id: text("id").primaryKey(),
    recordedAt: text("recorded_at").notNull(),
    category: text("category")
      .$type<"strength" | "cardio" | "bodyweight">()
      .notNull(),
    exerciseName: text("exercise_name").notNull(),
    metricValue: real("metric_value").notNull(),
    reps: integer("reps"),
    rpe: integer("rpe"),
    source: text("source").$type<"garmin" | "chat" | "player">().notNull(),
  },
  (table) => [
    index("benchmarks_recorded_at_idx").on(table.recordedAt),
    index("benchmarks_cat_ex_date_idx").on(
      table.category,
      table.exerciseName,
      table.recordedAt
    ),
    check(
      "benchmarks_recorded_at_fmt",
      sql`${table.recordedAt} GLOB ${sql.raw(`'${ISO_DATE_GLOB}'`)}`
    ),
    check(
      "benchmarks_category_enum",
      sql`${table.category} IN ('strength', 'cardio', 'bodyweight')`
    ),
    check(
      "benchmarks_exercise_len",
      sql`length(${table.exerciseName}) BETWEEN 1 AND 120`
    ),
    check(
      "benchmarks_metric_range",
      sql`${table.metricValue} > 0 AND ${table.metricValue} <= 10000`
    ),
    check(
      "benchmarks_reps_range",
      sql`${table.reps} IS NULL OR (${table.reps} >= 0 AND ${table.reps} <= 500)`
    ),
    check(
      "benchmarks_rpe_range",
      sql`${table.rpe} IS NULL OR (${table.rpe} BETWEEN 1 AND 10)`
    ),
    check(
      "benchmarks_source_enum",
      sql`${table.source} IN ('garmin', 'chat', 'player')`
    ),
  ]
);

export const youtubeChannels = sqliteTable(
  "youtube_channels",
  {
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
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    lastRefreshedAt: integer("last_refreshed_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    check(
      "youtube_channels_name_len",
      sql`length(${table.channelName}) BETWEEN 1 AND 120`
    ),
    check(
      "youtube_channels_bucket_enum",
      sql`${table.defaultBucket} IN ('strength', 'cardio', 'mobility', 'core', 'streak_saver', 'warmup', 'cooldown')`
    ),
    check("youtube_channels_enabled_bool", sql`${table.enabled} IN (0, 1)`),
  ]
);

export const videos = sqliteTable(
  "videos",
  {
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
    lastPlayedAt: integer("last_played_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("videos_bucket_idx").on(table.bucket),
    index("videos_bucket_tier_idx").on(table.bucket, table.difficultyTier),
    check(
      "videos_bucket_enum",
      sql`${table.bucket} IN ('strength', 'cardio', 'mobility', 'core', 'streak_saver', 'warmup', 'cooldown')`
    ),
    check(
      "videos_tier_range",
      sql`${table.difficultyTier} BETWEEN 1 AND 3`
    ),
    check(
      "videos_duration_range",
      sql`${table.durationSec} > 0 AND ${table.durationSec} <= 14400`
    ),
  ]
);

export const workoutSessions = sqliteTable(
  "workout_sessions",
  {
    id: text("id").primaryKey(),
    scheduledDate: text("scheduled_date").notNull(),
    slot: text("slot").$type<
      "morning" | "evening" | "last_call" | "manual" | "chat"
    >(),
    skillUsed: text("skill_used").notNull(),
    warmupVideoId: text("warmup_video_id").references(() => videos.id, {
      onDelete: "set null",
    }),
    mainVideoIdsJson: text("main_video_ids_json", { mode: "json" })
      .$type<string[]>()
      .notNull(),
    cooldownVideoId: text("cooldown_video_id").references(() => videos.id, {
      onDelete: "set null",
    }),
    status: text("status")
      .$type<"pending" | "completed" | "skipped" | "deferred_evening">()
      .notNull()
      .default("pending"),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index("workout_sessions_scheduled_date_idx").on(
      table.scheduledDate,
      table.createdAt
    ),
    check(
      "workout_sessions_date_fmt",
      sql`${table.scheduledDate} GLOB ${sql.raw(`'${ISO_DATE_GLOB}'`)}`
    ),
    check(
      "workout_sessions_slot_enum",
      sql`${table.slot} IS NULL OR ${table.slot} IN ('morning', 'evening', 'last_call', 'manual', 'chat')`
    ),
    check(
      "workout_sessions_skill_len",
      sql`length(${table.skillUsed}) BETWEEN 1 AND 80`
    ),
    check(
      "workout_sessions_status_enum",
      sql`${table.status} IN ('pending', 'completed', 'skipped', 'deferred_evening')`
    ),
  ]
);

export const activityLogs = sqliteTable(
  "activity_logs",
  {
    id: text("id").primaryKey(),
    localDate: text("local_date").notNull(),
    startedAt: integer("started_at", { mode: "timestamp_ms" }),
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
  },
  (table) => [
    index("activity_logs_local_date_idx").on(table.localDate),
    index("activity_logs_category_date_idx").on(
      table.category,
      table.localDate
    ),
    check(
      "activity_logs_local_date_fmt",
      sql`${table.localDate} GLOB ${sql.raw(`'${ISO_DATE_GLOB}'`)}`
    ),
    check(
      "activity_logs_source_enum",
      sql`${table.source} IN ('youtube', 'garmin', 'manual')`
    ),
    check(
      "activity_logs_category_enum",
      sql`${table.category} IN ('strength', 'cardio', 'mobility', 'other')`
    ),
    check(
      "activity_logs_duration_range",
      sql`${table.durationSec} >= 0 AND ${table.durationSec} <= 86400`
    ),
    check(
      "activity_logs_rpe_range",
      sql`${table.rpe} IS NULL OR (${table.rpe} BETWEEN 1 AND 10)`
    ),
    check(
      "activity_logs_avg_hr_range",
      sql`${table.avgHr} IS NULL OR (${table.avgHr} BETWEEN 25 AND 260)`
    ),
    check(
      "activity_logs_calories_range",
      sql`${table.calories} IS NULL OR (${table.calories} BETWEEN 0 AND 20000)`
    ),
    check(
      "activity_logs_note_len",
      sql`${table.trainerNote} IS NULL OR length(${table.trainerNote}) <= 1000`
    ),
  ]
);

export const appState = sqliteTable(
  "app_state",
  {
    id: integer("id").primaryKey().default(1),
    rampModeEnabled: integer("ramp_mode_enabled", { mode: "boolean" })
      .notNull()
      .default(true),
    rampCompletedMornings: integer("ramp_completed_mornings")
      .notNull()
      .default(0),
    deferredToEveningDate: text("deferred_to_evening_date"),
    restDayDate: text("rest_day_date"),
    currentStreak: integer("current_streak").notNull().default(0),
    longestStreak: integer("longest_streak").notNull().default(0),
    streakFreezes: integer("streak_freezes").notNull().default(0),
    lastActiveDate: text("last_active_date"),
    weeklyIntensityMins: integer("weekly_intensity_mins").notNull().default(0),
    weeklyStrengthCount: integer("weekly_strength_count").notNull().default(0),
    garminStatus: text("garmin_status")
      .$type<"connected" | "needs_reauth" | "unconfigured">()
      .notNull()
      .default("unconfigured"),
    garminNeedsReauthAlertedAt: integer("garmin_needs_reauth_alerted_at", {
      mode: "timestamp_ms",
    }),
    garminKeyExpiryAlertedDate: text("garmin_key_expiry_alerted_date"),
    lastGarminSyncAt: integer("last_garmin_sync_at", { mode: "timestamp_ms" }),
    lastOvernightSleepHours: real("last_overnight_sleep_hours"),
    lastOvernightHrv: real("last_overnight_hrv"),
    baselineHrv: real("baseline_hrv"),
    athleteProfileJson: text("athlete_profile_json", {
      mode: "json",
    }).$type<AthleteProfile>(),
  },
  (table) => [
    check("app_state_singleton_id", sql`${table.id} = 1`),
    check(
      "app_state_ramp_enabled_bool",
      sql`${table.rampModeEnabled} IN (0, 1)`
    ),
    check(
      "app_state_ramp_completed_nonneg",
      sql`${table.rampCompletedMornings} >= 0`
    ),
    check(
      "app_state_deferred_date_fmt",
      sql`${table.deferredToEveningDate} IS NULL OR ${table.deferredToEveningDate} GLOB ${sql.raw(`'${ISO_DATE_GLOB}'`)}`
    ),
    check(
      "app_state_rest_date_fmt",
      sql`${table.restDayDate} IS NULL OR ${table.restDayDate} GLOB ${sql.raw(`'${ISO_DATE_GLOB}'`)}`
    ),
    check("app_state_streak_nonneg", sql`${table.currentStreak} >= 0`),
    check("app_state_longest_nonneg", sql`${table.longestStreak} >= 0`),
    check(
      "app_state_freezes_range",
      sql`${table.streakFreezes} BETWEEN 0 AND 2`
    ),
    check(
      "app_state_last_active_fmt",
      sql`${table.lastActiveDate} IS NULL OR ${table.lastActiveDate} GLOB ${sql.raw(`'${ISO_DATE_GLOB}'`)}`
    ),
    check(
      "app_state_weekly_who_range",
      sql`${table.weeklyIntensityMins} BETWEEN 0 AND 10080`
    ),
    check(
      "app_state_weekly_strength_range",
      sql`${table.weeklyStrengthCount} BETWEEN 0 AND 50`
    ),
    check(
      "app_state_garmin_status_enum",
      sql`${table.garminStatus} IN ('connected', 'needs_reauth', 'unconfigured')`
    ),
    check(
      "app_state_key_expiry_fmt",
      sql`${table.garminKeyExpiryAlertedDate} IS NULL OR ${table.garminKeyExpiryAlertedDate} GLOB ${sql.raw(`'${ISO_DATE_GLOB}'`)}`
    ),
    check(
      "app_state_sleep_range",
      sql`${table.lastOvernightSleepHours} IS NULL OR (${table.lastOvernightSleepHours} >= 0 AND ${table.lastOvernightSleepHours} <= 24)`
    ),
    check(
      "app_state_hrv_range",
      sql`${table.lastOvernightHrv} IS NULL OR (${table.lastOvernightHrv} >= 0 AND ${table.lastOvernightHrv} <= 400)`
    ),
    check(
      "app_state_baseline_hrv_range",
      sql`${table.baselineHrv} IS NULL OR (${table.baselineHrv} >= 15 AND ${table.baselineHrv} <= 200)`
    ),
    check(
      "app_state_profile_len",
      sql`${table.athleteProfileJson} IS NULL OR length(${table.athleteProfileJson}) <= 8192`
    ),
  ]
);

export const scheduleRuns = sqliteTable(
  "schedule_runs",
  {
    scheduleId: text("schedule_id")
      .$type<
        | "night_prep"
        | "morning_dispatch"
        | "five_min_nudge"
        | "daytime_sweep"
        | "evening_retry"
        | "last_call"
        | "sunday_review"
        | "garmin_key_expiry"
      >()
      .notNull(),
    localDate: text("local_date").notNull(),
    status: text("status")
      .$type<"running" | "completed" | "skipped" | "failed">()
      .notNull(),
    sessionId: text("session_id").references(() => workoutSessions.id, {
      onDelete: "set null",
    }),
    secondarySessionId: text("secondary_session_id").references(
      () => workoutSessions.id,
      { onDelete: "set null" }
    ),
    notifiedAt: integer("notified_at", { mode: "timestamp_ms" }),
    errorCode: text("error_code"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    primaryKey({ columns: [table.scheduleId, table.localDate] }),
    check(
      "schedule_runs_schedule_enum",
      sql`${table.scheduleId} IN ('night_prep', 'morning_dispatch', 'five_min_nudge', 'daytime_sweep', 'evening_retry', 'last_call', 'sunday_review', 'garmin_key_expiry')`
    ),
    check(
      "schedule_runs_local_date_fmt",
      sql`${table.localDate} GLOB ${sql.raw(`'${ISO_DATE_GLOB}'`)}`
    ),
    check(
      "schedule_runs_status_enum",
      sql`${table.status} IN ('running', 'completed', 'skipped', 'failed')`
    ),
    check(
      "schedule_runs_error_code_len",
      sql`${table.errorCode} IS NULL OR length(${table.errorCode}) <= 80`
    ),
  ]
);

export const chatMessages = sqliteTable(
  "chat_messages",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id").notNull(),
    role: text("role").$type<"user" | "assistant">().notNull(),
    content: text("content").notNull(),
    proposedActionJson: text("proposed_action_json", { mode: "json" }).$type<
      Record<string, unknown>
    >(),
    actionStatus: text("action_status")
      .$type<"none" | "pending" | "confirmed" | "rejected">()
      .notNull()
      .default("none"),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [
    index("chat_messages_conv_created_idx").on(
      table.conversationId,
      table.createdAt
    ),
    check("chat_messages_role_enum", sql`${table.role} IN ('user', 'assistant')`),
    check(
      "chat_messages_content_len",
      sql`length(${table.content}) <= 8000`
    ),
    check(
      "chat_messages_proposed_len",
      sql`${table.proposedActionJson} IS NULL OR length(${table.proposedActionJson}) <= 8192`
    ),
    check(
      "chat_messages_action_status_enum",
      sql`${table.actionStatus} IN ('none', 'pending', 'confirmed', 'rejected')`
    ),
  ]
);

export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    endpoint: text("endpoint").notNull().unique(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    lastSuccessAt: integer("last_success_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    check(
      "push_subscriptions_https",
      sql`${table.endpoint} LIKE 'https://%'`
    ),
  ]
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
  scheduleRuns,
  chatMessages,
  pushSubscriptions,
};
