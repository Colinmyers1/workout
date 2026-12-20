import { randomUUID } from "node:crypto";
import { SEED_CHANNELS, SEED_VIDEOS } from "../../../../db/seed";
import {
  addDaysToIsoDate,
  computeNextStreak,
  computeOkrPacing,
  evaluateProgressiveOverload,
  getEasternDateString,
  selectFreshVideosForSession,
  selectMorningModality,
  type VideoBucket,
} from "../../../../lib/coaching-rules";
import { buildDemoDashboardSummary } from "../../../../lib/session-service";
import { skillToBucket, skillToCategory } from "./format";
import type {
  SerializedActivityLog,
  SerializedAppState,
  SerializedBenchmark,
  SerializedChannel,
  SerializedDashboardSummary,
  SerializedKeyResult,
  SerializedObjective,
  SerializedSession,
  SerializedVideo,
} from "./types";

interface DemoStoreState {
  appState: SerializedAppState;
  sessions: Map<string, SerializedSession>;
  logs: SerializedActivityLog[];
  benchmarks: SerializedBenchmark[];
  channels: SerializedChannel[];
  videos: SerializedVideo[];
  objective: SerializedObjective;
  keyResults: SerializedKeyResult[];
}

declare global {
  var __pathfitDemoStore: DemoStoreState | undefined;
}

function createInitialDemoStore(): DemoStoreState {
  const now = new Date();
  const base = buildDemoDashboardSummary(now);
  const todayEt = base.todayEt;

  const videos: SerializedVideo[] = SEED_VIDEOS.map((v) => ({
    id: v.id,
    youtubeId: v.youtubeId,
    channelName: v.channelName,
    title: v.title,
    bucket: v.bucket as VideoBucket,
    difficultyTier: v.difficultyTier ?? 1,
    durationSec: v.durationSec,
    lastPlayedAt: null,
  }));

  const channels: SerializedChannel[] = SEED_CHANNELS.map((c) => ({
    id: c.id,
    channelId: c.channelId,
    channelName: c.channelName,
    defaultBucket: c.defaultBucket as VideoBucket,
    enabled: c.enabled ?? true,
    lastRefreshedAt: null,
  }));

  // Generate calm, realistic 90-day demo activity logs for the heatmap
  const demoLogs: SerializedActivityLog[] = [];
  const patternOffsets = [
    1, 2, 4, 6, 7, 9, 11, 13, 14, 16, 18, 20, 21, 23, 25, 28, 30, 32, 34, 37,
    39, 41, 43, 46, 49, 51, 53, 56, 59, 62, 65, 68, 71, 74, 77, 81, 84,
  ];
  for (const offset of patternOffsets) {
    const localDate = addDaysToIsoDate(todayEt, -offset);
    const category =
      offset % 3 === 0 ? "strength" : offset % 3 === 1 ? "cardio" : "mobility";
    demoLogs.push({
      id: `log-demo-${offset}`,
      localDate,
      startedAt: new Date(`${localDate}T12:00:00.000Z`).toISOString(),
      source: offset % 4 === 0 ? "garmin" : "youtube",
      category,
      durationSec: offset % 3 === 0 ? 1800 : offset % 3 === 1 ? 1320 : 900,
      rpe: offset <= 14 ? (offset % 2 === 0 ? 6 : 7) : 6,
      sessionId: null,
      garminActivityId: null,
      avgHr: category === "cardio" ? 142 : category === "strength" ? 124 : 98,
      calories: category === "cardio" ? 245 : category === "strength" ? 190 : 85,
      trainerNote:
        offset === 1
          ? "Felt steady. Left shoulder relaxed on overhead press."
          : offset === 4
            ? "Solid Zone 2 rhythm before breakfast."
            : null,
    });
  }

  const demoBenchmarks: SerializedBenchmark[] = [
    {
      id: "bench-demo-1",
      recordedAt: addDaysToIsoDate(todayEt, -2),
      category: "strength",
      exerciseName: "Goblet Squat",
      metricValue: 45,
      reps: 10,
      rpe: 6,
      source: "player",
    },
    {
      id: "bench-demo-2",
      recordedAt: addDaysToIsoDate(todayEt, -6),
      category: "strength",
      exerciseName: "Goblet Squat",
      metricValue: 45,
      reps: 10,
      rpe: 6,
      source: "player",
    },
    {
      id: "bench-demo-3",
      recordedAt: addDaysToIsoDate(todayEt, -4),
      category: "strength",
      exerciseName: "DB Floor Press",
      metricValue: 35,
      reps: 12,
      rpe: 7,
      source: "player",
    },
  ];

  const todaySession: SerializedSession | null = base.todaySession
    ? {
        ...base.todaySession,
        completedAt: base.todaySession.completedAt?.toISOString() ?? null,
        createdAt: base.todaySession.createdAt.toISOString(),
        warmupVideo: base.todaySession.warmupVideo
          ? {
              ...base.todaySession.warmupVideo,
              bucket: base.todaySession.warmupVideo.bucket as VideoBucket,
              lastPlayedAt: null,
            }
          : null,
        mainVideos: base.todaySession.mainVideos.map((v) => ({
          ...v,
          bucket: v.bucket as VideoBucket,
          lastPlayedAt: null,
        })),
        cooldownVideo: base.todaySession.cooldownVideo
          ? {
              ...base.todaySession.cooldownVideo,
              bucket: base.todaySession.cooldownVideo.bucket as VideoBucket,
              lastPlayedAt: null,
            }
          : null,
      }
    : null;

  const sessions = new Map<string, SerializedSession>();
  if (todaySession) {
    sessions.set(todaySession.id, todaySession);
  }

  return {
    appState: {
      ...base.appState,
      garminNeedsReauthAlertedAt: null,
      lastGarminSyncAt: null,
      athleteProfileJson: base.appState.athleteProfileJson ?? null,
    },
    sessions,
    logs: demoLogs.sort((a, b) => b.localDate.localeCompare(a.localDate)),
    benchmarks: demoBenchmarks,
    channels,
    videos,
    objective: base.objectives[0].objective,
    keyResults: base.objectives[0].keyResults,
  };
}

function getStore(): DemoStoreState {
  if (!globalThis.__pathfitDemoStore) {
    globalThis.__pathfitDemoStore = createInitialDemoStore();
  }
  return globalThis.__pathfitDemoStore;
}

export function getDemoDashboard(): SerializedDashboardSummary {
  const store = getStore();
  const now = new Date();
  const todayEt = getEasternDateString(now);
  const fourteenDaysAgo = addDaysToIsoDate(todayEt, -14);
  const ninetyDaysAgo = addDaysToIsoDate(todayEt, -90);

  const sessionsList = Array.from(store.sessions.values()).sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  );
  const todaySession =
    sessionsList.find((s) => s.scheduledDate === todayEt) ?? null;

  const recentLogs = store.logs
    .filter((l) => l.localDate >= fourteenDaysAgo)
    .sort((a, b) => b.localDate.localeCompare(a.localDate));

  const heatmapLogs = store.logs
    .filter((l) => l.localDate >= ninetyDaysAgo)
    .sort((a, b) => b.localDate.localeCompare(a.localDate));

  const recommendation = selectMorningModality({
    rampModeEnabled: store.appState.rampModeEnabled,
    rampCompletedMornings: store.appState.rampCompletedMornings,
    sleepHours: store.appState.lastOvernightSleepHours,
    hrv: store.appState.lastOvernightHrv,
    baselineHrv: store.appState.baselineHrv,
    weeklyIntensityMins: store.appState.weeklyIntensityMins,
    weeklyStrengthCount: store.appState.weeklyStrengthCount,
    recentSkills: sessionsList.slice(0, 5).map((s) => s.skillUsed),
    targetWeeklyIntensityMins:
      store.appState.athleteProfileJson?.targetWeeklyIntensityMins ?? 150,
    targetWeeklyStrengthCount:
      store.appState.athleteProfileJson?.targetWeeklyStrengthCount ?? 2,
  });

  const overloadSuggestion = evaluateProgressiveOverload(
    store.benchmarks,
    store.appState.lastOvernightHrv,
    store.appState.baselineHrv,
    recentLogs.map((l) => l.trainerNote).filter((n): n is string => Boolean(n))
  );

  // Keep demo streak KR synced dynamically
  const syncedKrs = store.keyResults.map((kr) => {
    if (kr.metricType === "who_minutes") {
      return { ...kr, currentValue: store.appState.weeklyIntensityMins };
    }
    if (kr.metricType === "streak_days") {
      return { ...kr, currentValue: store.appState.currentStreak };
    }
    return kr;
  });

  return {
    isDemo: true,
    todayEt,
    appState: { ...store.appState },
    garminSyncStale: true,
    baseline: {
      id: "base-demo-1",
      capturedAt: addDaysToIsoDate(todayEt, -21),
      weightLbs: 184.5,
      vo2Max: 44,
      restingHr: 56,
      avgWeeklyIntensityMins: 82,
      benchmarksJson: null,
    },
    todaySession,
    recommendation,
    overloadSuggestion,
    objectives: [
      {
        objective: store.objective,
        keyResults: syncedKrs,
        pacing: computeOkrPacing(store.objective, syncedKrs, now),
      },
    ],
    recentLogs,
    heatmapLogs,
    recentBenchmarks: store.benchmarks.slice(0, 20),
    channels: store.channels,
    videoCount: store.videos.length,
  };
}

export function getDemoSession(sessionId: string): SerializedSession | null {
  return getStore().sessions.get(sessionId) ?? null;
}

export function createDemoSession(input: {
  skillUsed: string;
  scheduledDate?: string;
  bucket?: string;
  difficultyTier?: number;
  targetDurationMin?: number;
  warmupVideoId?: string | null;
  mainVideoIds?: string[];
  cooldownVideoId?: string | null;
}): SerializedSession {
  const store = getStore();
  const now = new Date();
  const scheduledDate = input.scheduledDate ?? getEasternDateString(now);
  const bucket = input.bucket ?? skillToBucket(input.skillUsed);
  const byId = new Map(store.videos.map((v) => [v.id, v]));

  let warmupVideo: SerializedVideo | null = null;
  let mainVideos: SerializedVideo[] = [];
  let cooldownVideo: SerializedVideo | null = null;

  if (input.mainVideoIds && input.mainVideoIds.length > 0) {
    warmupVideo = input.warmupVideoId
      ? (byId.get(input.warmupVideoId) ?? null)
      : null;
    mainVideos = input.mainVideoIds
      .map((id) => byId.get(id))
      .filter((v): v is SerializedVideo => Boolean(v));
    cooldownVideo = input.cooldownVideoId
      ? (byId.get(input.cooldownVideoId) ?? null)
      : null;
  } else {
    const picked = selectFreshVideosForSession(store.videos, {
      bucket,
      difficultyTier: input.difficultyTier ?? 1,
      targetDurationSec: (input.targetDurationMin ?? (bucket === "streak_saver" ? 10 : 25)) * 60,
      now,
    });
    warmupVideo = picked.warmup;
    mainVideos = picked.main;
    cooldownVideo = picked.cooldown;
  }

  const totalDurationSec =
    (warmupVideo?.durationSec ?? 0) +
    mainVideos.reduce((s, v) => s + v.durationSec, 0) +
    (cooldownVideo?.durationSec ?? 0);

  const session: SerializedSession = {
    id: `sess-demo-${randomUUID().slice(0, 8)}`,
    scheduledDate,
    skillUsed: input.skillUsed,
    warmupVideoId: warmupVideo?.id ?? null,
    mainVideoIdsJson: mainVideos.map((v) => v.id),
    cooldownVideoId: cooldownVideo?.id ?? null,
    status: "pending",
    completedAt: null,
    createdAt: now.toISOString(),
    warmupVideo,
    mainVideos,
    cooldownVideo,
    totalDurationSec,
  };

  store.sessions.set(session.id, session);
  return session;
}

export function updateDemoSessionStatus(
  sessionId: string,
  status: "completed" | "skipped" | "deferred_evening"
): SerializedSession | null {
  const store = getStore();
  const existing = store.sessions.get(sessionId);
  if (!existing) return null;
  const updated: SerializedSession = {
    ...existing,
    status,
    completedAt: status === "completed" ? new Date().toISOString() : existing.completedAt,
  };
  store.sessions.set(sessionId, updated);
  return updated;
}

export function completeDemoSessionWithDebrief(
  sessionId: string,
  debrief: {
    rpe?: number | null;
    trainerNote?: string | null;
    benchmark?: {
      exerciseName: string;
      category: "strength" | "cardio" | "bodyweight";
      metricValue: number;
      reps?: number | null;
      rpe?: number | null;
    } | null;
  }
) {
  const store = getStore();
  const existing = store.sessions.get(sessionId);
  if (!existing) return null;

  if (existing.status === "completed") {
    return {
      session: existing,
      alreadyCompleted: true,
      appState: { ...store.appState },
    };
  }

  const now = new Date();
  const updatedSession: SerializedSession = {
    ...existing,
    status: "completed",
    completedAt: now.toISOString(),
  };
  store.sessions.set(sessionId, updatedSession);

  const durationSec = existing.totalDurationSec > 0 ? existing.totalDurationSec : 600;
  const category = skillToCategory(existing.skillUsed);

  const log: SerializedActivityLog = {
    id: `log-demo-${randomUUID().slice(0, 8)}`,
    localDate: existing.scheduledDate,
    startedAt: new Date(now.getTime() - durationSec * 1000).toISOString(),
    source: "youtube",
    category,
    durationSec,
    rpe: debrief.rpe ?? null,
    sessionId: existing.id,
    garminActivityId: null,
    avgHr: null,
    calories: null,
    trainerNote: debrief.trainerNote ?? null,
  };
  store.logs.unshift(log);

  let benchmark: SerializedBenchmark | null = null;
  if (debrief.benchmark) {
    benchmark = {
      id: `bench-demo-${randomUUID().slice(0, 8)}`,
      recordedAt: existing.scheduledDate,
      category: debrief.benchmark.category,
      exerciseName: debrief.benchmark.exerciseName,
      metricValue: debrief.benchmark.metricValue,
      reps: debrief.benchmark.reps ?? null,
      rpe: debrief.benchmark.rpe ?? debrief.rpe ?? null,
      source: "player",
    };
    store.benchmarks.unshift(benchmark);
  }

  const nextStreak = computeNextStreak(store.appState, existing.scheduledDate, true);
  store.appState = {
    ...store.appState,
    currentStreak: nextStreak.currentStreak,
    longestStreak: nextStreak.longestStreak,
    streakFreezes: nextStreak.streakFreezes,
    lastActiveDate: nextStreak.lastActiveDate,
    weeklyStrengthCount:
      category === "strength"
        ? store.appState.weeklyStrengthCount + 1
        : store.appState.weeklyStrengthCount,
    weeklyIntensityMins:
      store.appState.weeklyIntensityMins + Math.round(durationSec / 60),
    rampCompletedMornings:
      store.appState.rampModeEnabled && store.appState.rampCompletedMornings < 7
        ? store.appState.rampCompletedMornings + 1
        : store.appState.rampCompletedMornings,
  };

  return {
    session: updatedSession,
    alreadyCompleted: false,
    activityLog: log,
    benchmark,
    appState: { ...store.appState },
  };
}

export function patchDemoState(input: {
  rampModeEnabled?: boolean;
  markRestDay?: boolean | string;
  deferToEvening?: boolean | string;
  logManualActivity?: {
    category: "strength" | "cardio" | "mobility" | "other";
    durationSec: number;
    rpe?: number | null;
    trainerNote?: string | null;
    localDate?: string;
  };
  toggleChannel?: { id: string; enabled: boolean };
  addChannel?: {
    channelId: string;
    channelName: string;
    defaultBucket: VideoBucket;
  };
}): SerializedDashboardSummary {
  const store = getStore();
  const todayEt = getEasternDateString();

  if (typeof input.rampModeEnabled === "boolean") {
    store.appState.rampModeEnabled = input.rampModeEnabled;
  }

  if (input.markRestDay !== undefined) {
    store.appState.restDayDate =
      input.markRestDay === false
        ? null
        : typeof input.markRestDay === "string"
          ? input.markRestDay
          : todayEt;
  }

  if (input.deferToEvening !== undefined) {
    const targetDate =
      input.deferToEvening === false
        ? null
        : typeof input.deferToEvening === "string"
          ? input.deferToEvening
          : todayEt;
    store.appState.deferredToEveningDate = targetDate;
    if (targetDate) {
      for (const s of store.sessions.values()) {
        if (s.scheduledDate === targetDate && s.status === "pending") {
          store.sessions.set(s.id, { ...s, status: "deferred_evening" });
        }
      }
    }
  }

  if (input.logManualActivity) {
    const m = input.logManualActivity;
    const localDate = m.localDate ?? todayEt;
    store.logs.unshift({
      id: `log-man-demo-${randomUUID().slice(0, 8)}`,
      localDate,
      startedAt: new Date().toISOString(),
      source: "manual",
      category: m.category,
      durationSec: m.durationSec,
      rpe: m.rpe ?? null,
      sessionId: null,
      garminActivityId: null,
      avgHr: null,
      calories: null,
      trainerNote: m.trainerNote ?? null,
    });
    const nextStreak = computeNextStreak(
      store.appState,
      localDate,
      Math.round(m.durationSec / 60) >= 15
    );
    store.appState = {
      ...store.appState,
      currentStreak: nextStreak.currentStreak,
      longestStreak: nextStreak.longestStreak,
      streakFreezes: nextStreak.streakFreezes,
      lastActiveDate: nextStreak.lastActiveDate,
      weeklyStrengthCount:
        m.category === "strength"
          ? store.appState.weeklyStrengthCount + 1
          : store.appState.weeklyStrengthCount,
      weeklyIntensityMins:
        store.appState.weeklyIntensityMins + Math.round(m.durationSec / 60),
    };
  }

  if (input.toggleChannel) {
    store.channels = store.channels.map((ch) =>
      ch.id === input.toggleChannel?.id
        ? { ...ch, enabled: input.toggleChannel.enabled }
        : ch
    );
  }

  if (input.addChannel) {
    const exists = store.channels.some(
      (ch) => ch.channelId === input.addChannel?.channelId
    );
    if (!exists) {
      store.channels.push({
        id: `ch-demo-${randomUUID().slice(0, 8)}`,
        channelId: input.addChannel.channelId,
        channelName: input.addChannel.channelName,
        defaultBucket: input.addChannel.defaultBucket,
        enabled: true,
        lastRefreshedAt: null,
      });
    }
  }

  return getDemoDashboard();
}
