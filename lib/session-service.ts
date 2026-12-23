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
import {
  getActiveMinutesForDate,
  recalculateWeeklyStrengthCount,
} from "./activity-stats";
import {
  addDaysToIsoDate,
  computeNextStreak,
  computeOkrPacing,
  evaluateProgressiveOverload,
  getEasternDateString,
  isGarminSyncStale,
  isValidIsoCalendarDate,
  selectMorningModality,
  type MorningModalityDecision,
  type OkrPacingResult,
  type ProgressiveOverloadDecision,
} from "./coaching-rules";

export type VideoRow = typeof videos.$inferSelect;
export type SessionRow = typeof workoutSessions.$inferSelect;
export type ObjectiveRow = typeof objectives.$inferSelect;
export type KeyResultRow = typeof keyResults.$inferSelect;
export type ActivityLogRow = typeof activityLogs.$inferSelect;
export type BenchmarkRow = typeof benchmarks.$inferSelect;
export type BaselineRow = typeof baselineSnapshots.$inferSelect;
export type ChannelRow = typeof youtubeChannels.$inferSelect;

export type SessionSlot = "morning" | "evening" | "last_call" | "manual" | "chat";

export interface HydratedSession extends SessionRow {
  warmupVideo: VideoRow | null;
  mainVideos: VideoRow[];
  cooldownVideo: VideoRow | null;
  totalDurationSec: number;
}

export interface CreateWorkoutSessionInput {
  scheduledDate?: string;
  slot?: SessionSlot | null;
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

function hydrateSessionSync(
  db: PathFitDb,
  sessionRow: SessionRow
): HydratedSession {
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
      ? db.select().from(videos).where(inArray(videos.id, videoIds)).all()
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

/**
 * Validates that every explicitly supplied video ID exists in the `videos` table (W-16c).
 * Returns the list of missing IDs (empty when all exist).
 */
export function findMissingVideoIds(
  db: PathFitDb,
  ids: Array<string | null | undefined>
): string[] {
  const uniqueIds = Array.from(
    new Set(ids.filter((id): id is string => Boolean(id && id.trim())))
  );
  if (uniqueIds.length === 0) {
    return [];
  }
  const existing = db
    .select({ id: videos.id })
    .from(videos)
    .where(inArray(videos.id, uniqueIds))
    .all();
  const existingSet = new Set(existing.map((r) => r.id));
  return uniqueIds.filter((id) => !existingSet.has(id));
}

/**
 * Returns catalog videos whose channelName does not match any disabled
 * `youtube_channels` row (`enabled = false`, case-insensitive trimmed).
 */
export function listEnabledChannelVideos(db: PathFitDb): VideoRow[] {
  const disabledChannelNames = new Set(
    db
      .select({ channelName: youtubeChannels.channelName })
      .from(youtubeChannels)
      .where(eq(youtubeChannels.enabled, false))
      .all()
      .map((c) => c.channelName.trim().toLowerCase())
  );
  return db
    .select()
    .from(videos)
    .all()
    .filter(
      (v) => !disabledChannelNames.has(v.channelName.trim().toLowerCase())
    );
}

export async function createWorkoutSession(
  db: PathFitDb,
  input: CreateWorkoutSessionInput
): Promise<HydratedSession> {
  const id = `sess-${randomUUID()}`;
  const scheduledDate = input.scheduledDate ?? getEasternDateString();
  if (!isValidIsoCalendarDate(scheduledDate)) {
    throw new Error("Invalid scheduledDate");
  }

  const missing = findMissingVideoIds(db, [
    input.warmupVideoId,
    ...input.mainVideoIds,
    input.cooldownVideoId,
  ]);
  if (missing.length > 0) {
    throw new Error("One or more referenced video IDs do not exist");
  }

  const created = db
    .insert(workoutSessions)
    .values({
      id,
      scheduledDate,
      slot: input.slot ?? null,
      skillUsed: input.skillUsed,
      warmupVideoId: input.warmupVideoId ?? null,
      mainVideoIdsJson: input.mainVideoIds,
      cooldownVideoId: input.cooldownVideoId ?? null,
      status: input.status ?? "pending",
    })
    .returning()
    .get();

  return hydrateSessionSync(db, created);
}

export async function getSessionWithVideos(
  db: PathFitDb,
  sessionId: string
): Promise<HydratedSession | null> {
  const row = db
    .select()
    .from(workoutSessions)
    .where(eq(workoutSessions.id, sessionId))
    .get();

  if (!row) {
    return null;
  }

  return hydrateSessionSync(db, row);
}

/**
 * Atomically completes a workout session (idempotent: preserves existing completedAt
 * and does not duplicate activity logs or double-count streak/ramp/strength).
 * Uses a synchronous better-sqlite3 transaction.
 */
export async function completeSessionWithDebrief(
  db: PathFitDb,
  sessionId: string,
  debrief: CompleteSessionDebriefInput = {}
) {
  return db.transaction((tx) => {
    const row = tx
      .select()
      .from(workoutSessions)
      .where(eq(workoutSessions.id, sessionId))
      .get();

    if (!row) {
      throw new Error(`Workout session not found: ${sessionId}`);
    }

    const existing = hydrateSessionSync(tx as unknown as PathFitDb, row);

    if (existing.status === "completed") {
      const state = ensureAppStateRow(tx as unknown as PathFitDb);
      return {
        session: existing,
        alreadyCompleted: true,
        activityLog: null,
        benchmark: null,
        appState: state,
      };
    }

    const completedAt = debrief.completedAt ?? new Date();
    const state = ensureAppStateRow(tx as unknown as PathFitDb);

    tx.update(workoutSessions)
      .set({
        status: "completed",
        completedAt,
      })
      .where(eq(workoutSessions.id, sessionId))
      .run();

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
      tx.update(videos)
        .set({ lastPlayedAt: completedAt })
        .where(inArray(videos.id, playedVideoIds))
        .run();
    }

    const durationSec =
      debrief.durationSecOverride ??
      (existing.totalDurationSec > 0 ? existing.totalDurationSec : 300);
    const category =
      debrief.categoryOverride ?? inferCategoryFromSkill(existing.skillUsed);
    const startedAt = new Date(completedAt.getTime() - durationSec * 1000);

    const activityLog = tx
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
      .returning()
      .get();

    let benchmarkRow: BenchmarkRow | null = null;
    if (debrief.benchmark) {
      benchmarkRow = tx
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
        .returning()
        .get();
    }

    const weeklyStrengthCount = recalculateWeeklyStrengthCount(
      tx as unknown as PathFitDb,
      completedAt
    );
    const streak = computeNextStreak(state, existing.scheduledDate, true);
    const nextRampCount =
      state.rampModeEnabled && state.rampCompletedMornings < 7
        ? state.rampCompletedMornings + 1
        : state.rampCompletedMornings;

    const updatedState = tx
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
      .returning()
      .get();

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
  });
}

export async function logManualActivity(
  db: PathFitDb,
  input: ManualActivityInput
) {
  const now = new Date();
  const localDate = input.localDate ?? getEasternDateString(now);
  if (!isValidIsoCalendarDate(localDate)) {
    throw new Error("Invalid localDate");
  }

  const startedAt =
    input.startedAt === undefined || input.startedAt === null
      ? null
      : input.startedAt instanceof Date
        ? input.startedAt
        : Number.isFinite(Date.parse(input.startedAt))
          ? new Date(input.startedAt)
          : null;

  return db.transaction((tx) => {
    const log = tx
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
      .returning()
      .get();

    const state = ensureAppStateRow(tx as unknown as PathFitDb);
    const weeklyStrengthCount = recalculateWeeklyStrengthCount(
      tx as unknown as PathFitDb,
      now
    );
    const todayMins = getActiveMinutesForDate(
      tx as unknown as PathFitDb,
      localDate
    );
    const streak = computeNextStreak(state, localDate, todayMins >= 15);

    const updatedState = tx
      .update(appState)
      .set({
        weeklyStrengthCount,
        currentStreak: streak.currentStreak,
        longestStreak: streak.longestStreak,
        streakFreezes: streak.streakFreezes,
        lastActiveDate: streak.lastActiveDate,
      })
      .where(eq(appState.id, 1))
      .returning()
      .get();

    return { log, appState: updatedState };
  });
}

export async function deferToEvening(
  db: PathFitDb,
  dateEt: string = getEasternDateString()
) {
  if (!isValidIsoCalendarDate(dateEt)) {
    throw new Error("Invalid dateEt");
  }

  return db.transaction((tx) => {
    ensureAppStateRow(tx as unknown as PathFitDb);
    const updatedState = tx
      .update(appState)
      .set({ deferredToEveningDate: dateEt })
      .where(eq(appState.id, 1))
      .returning()
      .get();

    const pendingSessions = tx
      .select({ id: workoutSessions.id, status: workoutSessions.status })
      .from(workoutSessions)
      .where(eq(workoutSessions.scheduledDate, dateEt))
      .all();

    // Only transition pending sessions; never downgrade completed or skipped sessions.
    for (const s of pendingSessions) {
      if (s.status === "pending") {
        tx.update(workoutSessions)
          .set({ status: "deferred_evening", completedAt: null })
          .where(eq(workoutSessions.id, s.id))
          .run();
      }
    }

    return { deferredToEveningDate: dateEt, appState: updatedState };
  });
}

export async function markRestDay(
  db: PathFitDb,
  dateEt: string = getEasternDateString()
) {
  if (!isValidIsoCalendarDate(dateEt)) {
    throw new Error("Invalid dateEt");
  }

  return db.transaction((tx) => {
    ensureAppStateRow(tx as unknown as PathFitDb);
    const updatedState = tx
      .update(appState)
      .set({ restDayDate: dateEt })
      .where(eq(appState.id, 1))
      .returning()
      .get();

    return { restDayDate: dateEt, appState: updatedState };
  });
}

export async function getDashboardSummary(
  db: PathFitDb,
  now: Date = new Date()
): Promise<DashboardSummary> {
  const todayEt = getEasternDateString(now);
  const state = ensureAppStateRow(db);

  const latestBaseline = db
    .select()
    .from(baselineSnapshots)
    .orderBy(desc(baselineSnapshots.capturedAt))
    .limit(1)
    .get();

  const todaySessionRow = db
    .select()
    .from(workoutSessions)
    .where(eq(workoutSessions.scheduledDate, todayEt))
    .orderBy(desc(workoutSessions.createdAt))
    .limit(1)
    .get();

  const todaySession = todaySessionRow
    ? hydrateSessionSync(db, todaySessionRow)
    : null;

  const recentSessions = db
    .select({ skillUsed: workoutSessions.skillUsed })
    .from(workoutSessions)
    .orderBy(
      desc(workoutSessions.scheduledDate),
      desc(workoutSessions.createdAt)
    )
    .limit(5)
    .all();

  const sinceDate = addDaysToIsoDate(todayEt, -14);
  const recentLogs = db
    .select()
    .from(activityLogs)
    .where(gte(activityLogs.localDate, sinceDate))
    .orderBy(desc(activityLogs.localDate))
    .all();

  const recentBenchmarks = db
    .select()
    .from(benchmarks)
    .orderBy(desc(benchmarks.recordedAt))
    .limit(20)
    .all();

  const objectiveRows = db
    .select()
    .from(objectives)
    .where(eq(objectives.status, "active"))
    .all();

  const krRows =
    objectiveRows.length > 0
      ? db
          .select()
          .from(keyResults)
          .where(
            inArray(
              keyResults.objectiveId,
              objectiveRows.map((o) => o.id)
            )
          )
          .all()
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
    recentBuckets: recentLogs.map((l) => l.category),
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

  const channels = db.select().from(youtubeChannels).all();
  const allVideos = db.select({ id: videos.id }).from(videos).all();

  return {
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
