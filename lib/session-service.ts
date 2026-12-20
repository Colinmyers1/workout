import { randomUUID } from "node:crypto";
import { desc, eq, gte, inArray } from "drizzle-orm";
import { ensureAppStateRow, type PathFitDb } from "../db";
import {
  activityLogs,
  appState,
  baselineSnapshots,
  benchmarks,
  keyResults,
  objectives,
  videos,
  workoutSessions,
  youtubeChannels,
} from "../db/schema";
import { SEED_CHANNELS, SEED_VIDEOS } from "../db/seed";
import {
  addDaysToIsoDate,
  computeNextStreak,
  computeOkrPacing,
  evaluateProgressiveOverload,
  getEasternDateString,
  isGarminSyncStale,
  selectMorningModality,
  type MorningModalityDecision,
  type OkrPacingResult,
  type ProgressiveOverloadDecision,
} from "./coaching-rules";
import {
  getActiveMinutesForDate,
  recalculateWeeklyStrengthCount,
} from "./garmin-client";

export type VideoRow = typeof videos.$inferSelect;
export type SessionRow = typeof workoutSessions.$inferSelect;
export type ObjectiveRow = typeof objectives.$inferSelect;
export type KeyResultRow = typeof keyResults.$inferSelect;
export type ActivityLogRow = typeof activityLogs.$inferSelect;
export type BenchmarkRow = typeof benchmarks.$inferSelect;
export type BaselineRow = typeof baselineSnapshots.$inferSelect;
export type ChannelRow = typeof youtubeChannels.$inferSelect;

export interface HydratedSession extends SessionRow {
  warmupVideo: VideoRow | null;
  mainVideos: VideoRow[];
  cooldownVideo: VideoRow | null;
  totalDurationSec: number;
}

export interface CreateWorkoutSessionInput {
  scheduledDate?: string;
  skillUsed: string;
  warmupVideoId?: string | null;
  mainVideoIds: string[];
  cooldownVideoId?: string | null;
  status?: "pending" | "completed" | "skipped" | "deferred_evening";
}

export interface CompleteSessionDebriefInput {
  rpe?: number | null;
  trainerNote?: string | null;
  completedAt?: Date;
  durationSecOverride?: number | null;
  categoryOverride?: "strength" | "cardio" | "mobility" | "other";
  benchmark?: {
    exerciseName: string;
    category: "strength" | "cardio" | "bodyweight";
    metricValue: number;
    reps?: number | null;
    rpe?: number | null;
  } | null;
}

export interface ManualActivityInput {
  localDate?: string;
  category: "strength" | "cardio" | "mobility" | "other";
  durationSec: number;
  rpe?: number | null;
  trainerNote?: string | null;
  startedAt?: Date | string | null;
}

export interface DashboardSummary {
  isDemo: boolean;
  todayEt: string;
  appState: typeof appState.$inferSelect;
  garminSyncStale: boolean;
  baseline: BaselineRow | null;
  todaySession: HydratedSession | null;
  recommendation: MorningModalityDecision;
  overloadSuggestion: ProgressiveOverloadDecision;
  objectives: Array<{
    objective: ObjectiveRow;
    keyResults: KeyResultRow[];
    pacing: OkrPacingResult;
  }>;
  recentLogs: ActivityLogRow[];
  recentBenchmarks: BenchmarkRow[];
  channels: ChannelRow[];
  videoCount: number;
}

function inferCategoryFromSkill(
  skillUsed: string
): "strength" | "cardio" | "mobility" | "other" {
  const lower = skillUsed.toLowerCase();
  if (lower.includes("strength")) return "strength";
  if (lower.includes("cardio")) return "cardio";
  if (lower.includes("mobility") || lower.includes("recovery")) {
    return "mobility";
  }
  return "other";
}

async function hydrateSession(
  db: PathFitDb,
  sessionRow: SessionRow
): Promise<HydratedSession> {
  const videoIds = Array.from(
    new Set(
      [
        sessionRow.warmupVideoId,
        ...sessionRow.mainVideoIdsJson,
        sessionRow.cooldownVideoId,
      ].filter((id): id is string => Boolean(id))
    )
  );

  const fetched =
    videoIds.length > 0
      ? await db.select().from(videos).where(inArray(videos.id, videoIds))
      : [];

  const byId = new Map(fetched.map((v) => [v.id, v]));
  const warmupVideo = sessionRow.warmupVideoId
    ? (byId.get(sessionRow.warmupVideoId) ?? null)
    : null;
  const mainVideos = sessionRow.mainVideoIdsJson
    .map((id) => byId.get(id))
    .filter((v): v is VideoRow => Boolean(v));
  const cooldownVideo = sessionRow.cooldownVideoId
    ? (byId.get(sessionRow.cooldownVideoId) ?? null)
    : null;

  const totalDurationSec =
    (warmupVideo?.durationSec ?? 0) +
    mainVideos.reduce((sum, v) => sum + v.durationSec, 0) +
    (cooldownVideo?.durationSec ?? 0);

  return {
    ...sessionRow,
    warmupVideo,
    mainVideos,
    cooldownVideo,
    totalDurationSec,
  };
}

export async function createWorkoutSession(
  db: PathFitDb,
  input: CreateWorkoutSessionInput
): Promise<HydratedSession> {
  const id = `sess-${randomUUID()}`;
  const scheduledDate = input.scheduledDate ?? getEasternDateString();

  const [created] = await db
    .insert(workoutSessions)
    .values({
      id,
      scheduledDate,
      skillUsed: input.skillUsed,
      warmupVideoId: input.warmupVideoId ?? null,
      mainVideoIdsJson: input.mainVideoIds,
      cooldownVideoId: input.cooldownVideoId ?? null,
      status: input.status ?? "pending",
    })
    .returning();

  return hydrateSession(db, created);
}

export async function getSessionWithVideos(
  db: PathFitDb,
  sessionId: string
): Promise<HydratedSession | null> {
  const [row] = await db
    .select()
    .from(workoutSessions)
    .where(eq(workoutSessions.id, sessionId))
    .limit(1);

  if (!row) {
    return null;
  }

  return hydrateSession(db, row);
}

export async function completeSessionWithDebrief(
  db: PathFitDb,
  sessionId: string,
  debrief: CompleteSessionDebriefInput = {}
) {
  const existing = await getSessionWithVideos(db, sessionId);
  if (!existing) {
    throw new Error(`Workout session not found: ${sessionId}`);
  }

  if (existing.status === "completed") {
    const state = await ensureAppStateRow(db);
    return {
      session: existing,
      alreadyCompleted: true,
      appState: state,
    };
  }

  const completedAt = debrief.completedAt ?? new Date();
  const state = await ensureAppStateRow(db);

  await db
    .update(workoutSessions)
    .set({
      status: "completed",
      completedAt,
    })
    .where(eq(workoutSessions.id, sessionId));

  const playedVideoIds = Array.from(
    new Set(
      [
        existing.warmupVideoId,
        ...existing.mainVideoIdsJson,
        existing.cooldownVideoId,
      ].filter((id): id is string => Boolean(id))
    )
  );
  if (playedVideoIds.length > 0) {
    await db
      .update(videos)
      .set({ lastPlayedAt: completedAt })
      .where(inArray(videos.id, playedVideoIds));
  }

  const durationSec =
    debrief.durationSecOverride ??
    (existing.totalDurationSec > 0 ? existing.totalDurationSec : 300);
  const category =
    debrief.categoryOverride ?? inferCategoryFromSkill(existing.skillUsed);
  const startedAt = new Date(completedAt.getTime() - durationSec * 1000);

  const [activityLog] = await db
    .insert(activityLogs)
    .values({
      id: `log-yt-${randomUUID()}`,
      localDate: existing.scheduledDate,
      startedAt,
      source: "youtube",
      category,
      durationSec,
      rpe: debrief.rpe ?? null,
      sessionId: existing.id,
      trainerNote: debrief.trainerNote ?? null,
    })
    .returning();

  let benchmarkRow: BenchmarkRow | null = null;
  if (debrief.benchmark) {
    const [insertedBench] = await db
      .insert(benchmarks)
      .values({
        id: `bench-${randomUUID()}`,
        recordedAt: existing.scheduledDate,
        category: debrief.benchmark.category,
        exerciseName: debrief.benchmark.exerciseName,
        metricValue: debrief.benchmark.metricValue,
        reps: debrief.benchmark.reps ?? null,
        rpe: debrief.benchmark.rpe ?? debrief.rpe ?? null,
        source: "player",
      })
      .returning();
    benchmarkRow = insertedBench;
  }

  const weeklyStrengthCount = await recalculateWeeklyStrengthCount(
    db,
    completedAt
  );
  const streak = computeNextStreak(state, existing.scheduledDate, true);
  const nextRampCount =
    state.rampModeEnabled && state.rampCompletedMornings < 7
      ? state.rampCompletedMornings + 1
      : state.rampCompletedMornings;

  const [updatedState] = await db
    .update(appState)
    .set({
      weeklyStrengthCount,
      rampCompletedMornings: nextRampCount,
      currentStreak: streak.currentStreak,
      longestStreak: streak.longestStreak,
      streakFreezes: streak.streakFreezes,
      lastActiveDate: streak.lastActiveDate,
    })
    .where(eq(appState.id, 1))
    .returning();

  return {
    session: {
      ...existing,
      status: "completed" as const,
      completedAt,
    },
    alreadyCompleted: false,
    activityLog,
    benchmark: benchmarkRow,
    appState: updatedState,
  };
}

export async function logManualActivity(
  db: PathFitDb,
  input: ManualActivityInput
) {
  const now = new Date();
  const localDate = input.localDate ?? getEasternDateString(now);
  const startedAt =
    input.startedAt === undefined || input.startedAt === null
      ? null
      : input.startedAt instanceof Date
        ? input.startedAt
        : new Date(input.startedAt);

  const [log] = await db
    .insert(activityLogs)
    .values({
      id: `log-man-${randomUUID()}`,
      localDate,
      startedAt,
      source: "manual",
      category: input.category,
      durationSec: input.durationSec,
      rpe: input.rpe ?? null,
      trainerNote: input.trainerNote ?? null,
    })
    .returning();

  const state = await ensureAppStateRow(db);
  const weeklyStrengthCount = await recalculateWeeklyStrengthCount(db, now);
  const todayMins = await getActiveMinutesForDate(db, localDate);
  const streak = computeNextStreak(state, localDate, todayMins >= 15);

  const [updatedState] = await db
    .update(appState)
    .set({
      weeklyStrengthCount,
      currentStreak: streak.currentStreak,
      longestStreak: streak.longestStreak,
      streakFreezes: streak.streakFreezes,
      lastActiveDate: streak.lastActiveDate,
    })
    .where(eq(appState.id, 1))
    .returning();

  return { log, appState: updatedState };
}

export async function deferToEvening(
  db: PathFitDb,
  dateEt: string = getEasternDateString()
) {
  await ensureAppStateRow(db);
  const [updatedState] = await db
    .update(appState)
    .set({ deferredToEveningDate: dateEt })
    .where(eq(appState.id, 1))
    .returning();

  const pendingSessions = await db
    .select({ id: workoutSessions.id, status: workoutSessions.status })
    .from(workoutSessions)
    .where(eq(workoutSessions.scheduledDate, dateEt));

  for (const s of pendingSessions) {
    if (s.status === "pending") {
      await db
        .update(workoutSessions)
        .set({ status: "deferred_evening" })
        .where(eq(workoutSessions.id, s.id));
    }
  }

  return { deferredToEveningDate: dateEt, appState: updatedState };
}

export async function markRestDay(
  db: PathFitDb,
  dateEt: string = getEasternDateString()
) {
  await ensureAppStateRow(db);
  const [updatedState] = await db
    .update(appState)
    .set({ restDayDate: dateEt })
    .where(eq(appState.id, 1))
    .returning();

  return { restDayDate: dateEt, appState: updatedState };
}

export async function getDashboardSummary(
  db: PathFitDb,
  now: Date = new Date()
): Promise<DashboardSummary> {
  const todayEt = getEasternDateString(now);
  const state = await ensureAppStateRow(db);

  const [latestBaseline] = await db
    .select()
    .from(baselineSnapshots)
    .orderBy(desc(baselineSnapshots.capturedAt))
    .limit(1);

  const todaySessionRows = await db
    .select()
    .from(workoutSessions)
    .where(eq(workoutSessions.scheduledDate, todayEt))
    .orderBy(desc(workoutSessions.createdAt))
    .limit(1);

  const todaySession = todaySessionRows[0]
    ? await hydrateSession(db, todaySessionRows[0])
    : null;

  const recentSessions = await db
    .select({ skillUsed: workoutSessions.skillUsed })
    .from(workoutSessions)
    .orderBy(desc(workoutSessions.scheduledDate), desc(workoutSessions.createdAt))
    .limit(5);

  const sinceDate = addDaysToIsoDate(todayEt, -14);
  const recentLogs = await db
    .select()
    .from(activityLogs)
    .where(gte(activityLogs.localDate, sinceDate))
    .orderBy(desc(activityLogs.localDate));

  const recentBenchmarks = await db
    .select()
    .from(benchmarks)
    .orderBy(desc(benchmarks.recordedAt))
    .limit(20);

  const objectiveRows = await db
    .select()
    .from(objectives)
    .where(eq(objectives.status, "active"));

  const krRows =
    objectiveRows.length > 0
      ? await db
          .select()
          .from(keyResults)
          .where(
            inArray(
              keyResults.objectiveId,
              objectiveRows.map((o) => o.id)
            )
          )
      : [];

  const krsByObj = new Map<string, KeyResultRow[]>();
  for (const kr of krRows) {
    const list = krsByObj.get(kr.objectiveId) ?? [];
    list.push(kr);
    krsByObj.set(kr.objectiveId, list);
  }

  const hydratedObjectives = objectiveRows.map((objective) => {
    const krs = krsByObj.get(objective.id) ?? [];
    return {
      objective,
      keyResults: krs,
      pacing: computeOkrPacing(objective, krs, now),
    };
  });

  const recommendation = selectMorningModality({
    rampModeEnabled: state.rampModeEnabled,
    rampCompletedMornings: state.rampCompletedMornings,
    sleepHours: state.lastOvernightSleepHours,
    hrv: state.lastOvernightHrv,
    baselineHrv: state.baselineHrv,
    weeklyIntensityMins: state.weeklyIntensityMins,
    weeklyStrengthCount: state.weeklyStrengthCount,
    recentSkills: recentSessions.map((s) => s.skillUsed),
    targetWeeklyIntensityMins:
      state.athleteProfileJson?.targetWeeklyIntensityMins ?? 150,
    targetWeeklyStrengthCount:
      state.athleteProfileJson?.targetWeeklyStrengthCount ?? 2,
  });

  const overloadSuggestion = evaluateProgressiveOverload(
    recentBenchmarks,
    state.lastOvernightHrv,
    state.baselineHrv,
    recentLogs.map((l) => l.trainerNote).filter((n): n is string => Boolean(n))
  );

  const channels = await db.select().from(youtubeChannels);
  const allVideos = await db.select({ id: videos.id }).from(videos);

  return {
    isDemo: false,
    todayEt,
    appState: state,
    garminSyncStale: isGarminSyncStale(state.lastGarminSyncAt, now),
    baseline: latestBaseline ?? null,
    todaySession,
    recommendation,
    overloadSuggestion,
    objectives: hydratedObjectives,
    recentLogs,
    recentBenchmarks,
    channels,
    videoCount: allVideos.length,
  };
}

/**
 * Non-production demo dashboard fallback when DATABASE_URL is unset locally.
 * Reuses SEED_CHANNELS and SEED_VIDEOS so the UI renders realistically without a DB.
 */
export function buildDemoDashboardSummary(
  now: Date = new Date()
): DashboardSummary {
  const todayEt = getEasternDateString(now);
  const yesterdayEt = addDaysToIsoDate(todayEt, -1);

  const warmupRow = SEED_VIDEOS.find((v) => v.bucket === "warmup");
  const mainRow = SEED_VIDEOS.find((v) => v.bucket === "streak_saver");
  const cooldownRow = SEED_VIDEOS.find((v) => v.bucket === "cooldown");

  const toVideoRow = (v: (typeof SEED_VIDEOS)[number]): VideoRow => ({
    id: v.id,
    youtubeId: v.youtubeId,
    channelName: v.channelName,
    title: v.title,
    bucket: v.bucket,
    difficultyTier: v.difficultyTier ?? 1,
    durationSec: v.durationSec,
    lastPlayedAt: null,
  });

  const warmupVideo = warmupRow ? toVideoRow(warmupRow) : null;
  const mainVideos = mainRow ? [toVideoRow(mainRow)] : [];
  const cooldownVideo = cooldownRow ? toVideoRow(cooldownRow) : null;

  const demoState: typeof appState.$inferSelect = {
    id: 1,
    rampModeEnabled: true,
    rampCompletedMornings: 3,
    deferredToEveningDate: null,
    restDayDate: null,
    currentStreak: 3,
    longestStreak: 3,
    streakFreezes: 0,
    lastActiveDate: yesterdayEt,
    weeklyIntensityMins: 68,
    weeklyStrengthCount: 1,
    garminStatus: "unconfigured",
    garminNeedsReauthAlertedAt: null,
    lastGarminSyncAt: null,
    lastOvernightSleepHours: 7.4,
    lastOvernightHrv: 58,
    baselineHrv: 56,
    athleteProfileJson: {
      name: "Demo Athlete",
      goalsSummary: "Build a rock-solid morning habit and hit WHO weekly targets.",
      preferredStartTimeEt: "07:00",
      targetWeeklyIntensityMins: 150,
      targetWeeklyStrengthCount: 2,
    },
  };

  const demoObjective: ObjectiveRow = {
    id: "obj-demo-1",
    title: "Lock in the 12-Week Morning Habit",
    startDate: addDaysToIsoDate(todayEt, -21),
    targetDate: addDaysToIsoDate(todayEt, 63),
    status: "active",
  };

  const demoKrs: KeyResultRow[] = [
    {
      id: "kr-demo-who",
      objectiveId: demoObjective.id,
      metricType: "who_minutes",
      label: "Weekly WHO Intensity Minutes",
      baselineValue: 40,
      currentValue: 68,
      targetValue: 150,
      unit: "mins",
      source: "garmin",
    },
    {
      id: "kr-demo-streak",
      objectiveId: demoObjective.id,
      metricType: "streak_days",
      label: "Morning Streak",
      baselineValue: 0,
      currentValue: 3,
      targetValue: 30,
      unit: "days",
      source: "manual",
    },
  ];

  const todaySession: HydratedSession = {
    id: "sess-demo-today",
    scheduledDate: todayEt,
    skillUsed: "streak-saver",
    warmupVideoId: warmupVideo?.id ?? null,
    mainVideoIdsJson: mainVideos.map((v) => v.id),
    cooldownVideoId: cooldownVideo?.id ?? null,
    status: "pending",
    completedAt: null,
    createdAt: now,
    warmupVideo,
    mainVideos,
    cooldownVideo,
    totalDurationSec:
      (warmupVideo?.durationSec ?? 0) +
      mainVideos.reduce((s, v) => s + v.durationSec, 0) +
      (cooldownVideo?.durationSec ?? 0),
  };

  return {
    isDemo: true,
    todayEt,
    appState: demoState,
    garminSyncStale: true,
    baseline: null,
    todaySession,
    recommendation: selectMorningModality({
      rampModeEnabled: demoState.rampModeEnabled,
      rampCompletedMornings: demoState.rampCompletedMornings,
      sleepHours: demoState.lastOvernightSleepHours,
      hrv: demoState.lastOvernightHrv,
      baselineHrv: demoState.baselineHrv,
      weeklyIntensityMins: demoState.weeklyIntensityMins,
      weeklyStrengthCount: demoState.weeklyStrengthCount,
    }),
    overloadSuggestion: evaluateProgressiveOverload(
      [],
      demoState.lastOvernightHrv,
      demoState.baselineHrv,
      []
    ),
    objectives: [
      {
        objective: demoObjective,
        keyResults: demoKrs,
        pacing: computeOkrPacing(demoObjective, demoKrs, now),
      },
    ],
    recentLogs: [
      {
        id: "log-demo-1",
        localDate: yesterdayEt,
        startedAt: new Date(now.getTime() - 86_400_000),
        source: "youtube",
        category: "strength",
        durationSec: 1200,
        rpe: 6,
        sessionId: null,
        garminActivityId: null,
        avgHr: 128,
        calories: 185,
        trainerNote: "Demo preview session",
      },
    ],
    recentBenchmarks: [],
    channels: SEED_CHANNELS.map((c) => ({
      id: c.id,
      channelId: c.channelId,
      channelName: c.channelName,
      defaultBucket: c.defaultBucket,
      enabled: c.enabled ?? true,
      lastRefreshedAt: null,
    })),
    videoCount: SEED_VIDEOS.length,
  };
}
