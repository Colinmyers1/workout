import { desc, gte } from "drizzle-orm";
import { getDb } from "../../../../db";
import { activityLogs, appState } from "../../../../db/schema";
import {
  addDaysToIsoDate,
  getEasternDateString,
  type VideoBucket,
} from "../../../../lib/coaching-rules";
import { getGarminKeyExpiresAt } from "../../../../lib/env";
import {
  getDashboardSummary,
  getSessionWithVideos,
  type BaselineRow,
  type BenchmarkRow,
  type ChannelRow,
  type DashboardSummary,
  type HydratedSession,
  type KeyResultRow,
  type ObjectiveRow,
  type VideoRow,
} from "../../../../lib/session-service";
import type {
  SerializedActivityLog,
  SerializedAppState,
  SerializedAthleteProfile,
  SerializedBaseline,
  SerializedBenchmark,
  SerializedChannel,
  SerializedDashboardSummary,
  SerializedKeyResult,
  SerializedObjective,
  SerializedSession,
  SerializedVideo,
} from "./types";

function serializeProfile(
  raw: typeof appState.$inferSelect["athleteProfileJson"]
): SerializedAthleteProfile | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const out: SerializedAthleteProfile = {};
  if (typeof raw.name === "string") out.name = raw.name;
  if (typeof raw.goalsSummary === "string") out.goalsSummary = raw.goalsSummary;
  if (typeof raw.preferredStartTimeEt === "string") {
    out.preferredStartTimeEt = raw.preferredStartTimeEt;
  }
  if (typeof raw.targetWeeklyIntensityMins === "number") {
    out.targetWeeklyIntensityMins = raw.targetWeeklyIntensityMins;
  }
  if (typeof raw.targetWeeklyStrengthCount === "number") {
    out.targetWeeklyStrengthCount = raw.targetWeeklyStrengthCount;
  }
  if (Array.isArray(raw.availableEquipment)) {
    out.availableEquipment = raw.availableEquipment.filter(
      (item): item is string => typeof item === "string"
    );
  }
  if (typeof raw.injuriesOrNotes === "string") {
    out.injuriesOrNotes = raw.injuriesOrNotes;
  }
  return out;
}

/**
 * Explicit allowlist serializer for app_state (W-16a).
 * Never uses object spread (`...appState`) so no unexpected/future DB fields can leak.
 */
export function serializeAppState(
  state: typeof appState.$inferSelect
): SerializedAppState {
  return {
    id: state.id,
    rampModeEnabled: Boolean(state.rampModeEnabled),
    rampCompletedMornings: state.rampCompletedMornings,
    deferredToEveningDate: state.deferredToEveningDate ?? null,
    restDayDate: state.restDayDate ?? null,
    currentStreak: state.currentStreak,
    longestStreak: state.longestStreak,
    streakFreezes: state.streakFreezes,
    lastActiveDate: state.lastActiveDate ?? null,
    weeklyIntensityMins: state.weeklyIntensityMins,
    weeklyStrengthCount: state.weeklyStrengthCount,
    garminStatus: state.garminStatus,
    garminNeedsReauthAlertedAt: state.garminNeedsReauthAlertedAt
      ? state.garminNeedsReauthAlertedAt.toISOString()
      : null,
    garminKeyExpiresAt: getGarminKeyExpiresAt(),
    garminKeyExpiryAlertedDate: state.garminKeyExpiryAlertedDate ?? null,
    lastGarminSyncAt: state.lastGarminSyncAt
      ? state.lastGarminSyncAt.toISOString()
      : null,
    lastOvernightSleepHours: state.lastOvernightSleepHours ?? null,
    lastOvernightHrv: state.lastOvernightHrv ?? null,
    baselineHrv: state.baselineHrv ?? null,
    athleteProfileJson: serializeProfile(state.athleteProfileJson ?? null),
  };
}

function serializeVideo(v: VideoRow): SerializedVideo {
  return {
    id: v.id,
    youtubeId: v.youtubeId,
    channelName: v.channelName,
    title: v.title,
    bucket: v.bucket as VideoBucket,
    difficultyTier: v.difficultyTier,
    durationSec: v.durationSec,
    lastPlayedAt: v.lastPlayedAt ? v.lastPlayedAt.toISOString() : null,
  };
}

export function serializeSession(s: HydratedSession): SerializedSession {
  return {
    id: s.id,
    scheduledDate: s.scheduledDate,
    slot: s.slot ?? null,
    skillUsed: s.skillUsed,
    warmupVideoId: s.warmupVideoId ?? null,
    mainVideoIdsJson: s.mainVideoIdsJson,
    cooldownVideoId: s.cooldownVideoId ?? null,
    status: s.status,
    completedAt: s.completedAt ? s.completedAt.toISOString() : null,
    createdAt: s.createdAt.toISOString(),
    warmupVideo: s.warmupVideo ? serializeVideo(s.warmupVideo) : null,
    mainVideos: s.mainVideos.map(serializeVideo),
    cooldownVideo: s.cooldownVideo ? serializeVideo(s.cooldownVideo) : null,
    totalDurationSec: s.totalDurationSec,
  };
}

function serializeLog(
  l: typeof activityLogs.$inferSelect
): SerializedActivityLog {
  return {
    id: l.id,
    localDate: l.localDate,
    startedAt: l.startedAt ? l.startedAt.toISOString() : null,
    source: l.source,
    category: l.category,
    durationSec: l.durationSec,
    rpe: l.rpe ?? null,
    sessionId: l.sessionId ?? null,
    garminActivityId: l.garminActivityId ?? null,
    avgHr: l.avgHr ?? null,
    calories: l.calories ?? null,
    trainerNote: l.trainerNote ?? null,
  };
}

function serializeObjective(o: ObjectiveRow): SerializedObjective {
  return {
    id: o.id,
    title: o.title,
    startDate: o.startDate,
    targetDate: o.targetDate,
    status: o.status,
  };
}

function serializeKeyResult(kr: KeyResultRow): SerializedKeyResult {
  return {
    id: kr.id,
    objectiveId: kr.objectiveId,
    metricType: kr.metricType,
    label: kr.label,
    baselineValue: kr.baselineValue,
    currentValue: kr.currentValue,
    targetValue: kr.targetValue,
    unit: kr.unit,
    source: kr.source,
  };
}

function serializeBenchmark(b: BenchmarkRow): SerializedBenchmark {
  return {
    id: b.id,
    recordedAt: b.recordedAt,
    category: b.category,
    exerciseName: b.exerciseName,
    metricValue: b.metricValue,
    reps: b.reps ?? null,
    rpe: b.rpe ?? null,
    source: b.source,
  };
}

function serializeBaseline(b: BaselineRow): SerializedBaseline {
  return {
    id: b.id,
    capturedAt: b.capturedAt,
    weightLbs: b.weightLbs ?? null,
    vo2Max: b.vo2Max ?? null,
    restingHr: b.restingHr ?? null,
    avgWeeklyIntensityMins: b.avgWeeklyIntensityMins ?? null,
    benchmarksJson: b.benchmarksJson ?? null,
  };
}

function serializeChannel(ch: ChannelRow): SerializedChannel {
  return {
    id: ch.id,
    channelId: ch.channelId,
    channelName: ch.channelName,
    defaultBucket: ch.defaultBucket as VideoBucket,
    enabled: Boolean(ch.enabled),
    lastRefreshedAt: ch.lastRefreshedAt
      ? ch.lastRefreshedAt.toISOString()
      : null,
  };
}

function serializeSummary(
  summary: DashboardSummary,
  heatmapLogs: SerializedActivityLog[]
): SerializedDashboardSummary {
  return {
    todayEt: summary.todayEt,
    appState: serializeAppState(summary.appState),
    garminSyncStale: summary.garminSyncStale,
    baseline: summary.baseline ? serializeBaseline(summary.baseline) : null,
    todaySession: summary.todaySession
      ? serializeSession(summary.todaySession)
      : null,
    recommendation: summary.recommendation,
    overloadSuggestion: summary.overloadSuggestion,
    objectives: summary.objectives.map((item) => ({
      objective: serializeObjective(item.objective),
      keyResults: item.keyResults.map(serializeKeyResult),
      pacing: item.pacing,
    })),
    recentLogs: summary.recentLogs.map(serializeLog),
    heatmapLogs,
    recentBenchmarks: summary.recentBenchmarks.slice(0, 5).map(serializeBenchmark),
    channels: summary.channels.map(serializeChannel),
    videoCount: summary.videoCount,
  };
}

export async function loadSerializedDashboard(): Promise<SerializedDashboardSummary> {
  const db = getDb();
  const now = new Date();
  const todayEt = getEasternDateString(now);
  const ninetyDaysAgo = addDaysToIsoDate(todayEt, -90);

  const summary = await getDashboardSummary(db, now);
  const rawHeatmapLogs = db
    .select()
    .from(activityLogs)
    .where(gte(activityLogs.localDate, ninetyDaysAgo))
    .orderBy(desc(activityLogs.localDate))
    .all();

  return serializeSummary(summary, rawHeatmapLogs.map(serializeLog));
}

export async function loadSerializedSession(
  sessionId: string
): Promise<SerializedSession | null> {
  const session = await getSessionWithVideos(getDb(), sessionId);
  return session ? serializeSession(session) : null;
}
