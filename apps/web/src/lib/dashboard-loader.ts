import { desc, gte } from "drizzle-orm";
import { getDb } from "../../../../db";
import { activityLogs } from "../../../../db/schema";
import {
  addDaysToIsoDate,
  getEasternDateString,
  type VideoBucket,
} from "../../../../lib/coaching-rules";
import {
  getDashboardSummary,
  getSessionWithVideos,
  type DashboardSummary,
  type HydratedSession,
  type VideoRow,
} from "../../../../lib/session-service";
import { getDemoDashboard, getDemoSession } from "./demo-store";
import { isDemoFallbackAllowed } from "./server-auth";
import type {
  SerializedActivityLog,
  SerializedDashboardSummary,
  SerializedSession,
  SerializedVideo,
} from "./types";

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
    skillUsed: s.skillUsed,
    warmupVideoId: s.warmupVideoId,
    mainVideoIdsJson: s.mainVideoIdsJson,
    cooldownVideoId: s.cooldownVideoId,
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
    rpe: l.rpe,
    sessionId: l.sessionId,
    garminActivityId: l.garminActivityId,
    avgHr: l.avgHr,
    calories: l.calories,
    trainerNote: l.trainerNote,
  };
}

function serializeSummary(
  summary: DashboardSummary,
  heatmapLogs: SerializedActivityLog[]
): SerializedDashboardSummary {
  return {
    isDemo: summary.isDemo,
    todayEt: summary.todayEt,
    appState: {
      ...summary.appState,
      garminNeedsReauthAlertedAt: summary.appState.garminNeedsReauthAlertedAt
        ? summary.appState.garminNeedsReauthAlertedAt.toISOString()
        : null,
      lastGarminSyncAt: summary.appState.lastGarminSyncAt
        ? summary.appState.lastGarminSyncAt.toISOString()
        : null,
      athleteProfileJson: summary.appState.athleteProfileJson ?? null,
    },
    garminSyncStale: summary.garminSyncStale,
    baseline: summary.baseline,
    todaySession: summary.todaySession
      ? serializeSession(summary.todaySession)
      : null,
    recommendation: summary.recommendation,
    overloadSuggestion: summary.overloadSuggestion,
    objectives: summary.objectives,
    recentLogs: summary.recentLogs.map(serializeLog),
    heatmapLogs,
    recentBenchmarks: summary.recentBenchmarks,
    channels: summary.channels.map((ch) => ({
      ...ch,
      defaultBucket: ch.defaultBucket as VideoBucket,
      lastRefreshedAt: ch.lastRefreshedAt
        ? ch.lastRefreshedAt.toISOString()
        : null,
    })),
    videoCount: summary.videoCount,
  };
}

export async function loadSerializedDashboard(): Promise<SerializedDashboardSummary> {
  if (isDemoFallbackAllowed()) {
    return getDemoDashboard();
  }

  const db = getDb();
  const now = new Date();
  const todayEt = getEasternDateString(now);
  const ninetyDaysAgo = addDaysToIsoDate(todayEt, -90);

  const [summary, rawHeatmapLogs] = await Promise.all([
    getDashboardSummary(db, now),
    db
      .select()
      .from(activityLogs)
      .where(gte(activityLogs.localDate, ninetyDaysAgo))
      .orderBy(desc(activityLogs.localDate)),
  ]);

  return serializeSummary(summary, rawHeatmapLogs.map(serializeLog));
}

export async function loadSerializedSession(
  sessionId: string
): Promise<SerializedSession | null> {
  if (isDemoFallbackAllowed()) {
    return getDemoSession(sessionId);
  }

  const session = await getSessionWithVideos(getDb(), sessionId);
  return session ? serializeSession(session) : null;
}
