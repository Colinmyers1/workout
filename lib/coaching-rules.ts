import { getTimezone } from "./env";

export type SkillName =
  | "morning-strength"
  | "morning-cardio"
  | "mobility-recovery"
  | "core-stability"
  | "streak-saver";

export type VideoBucket =
  | "strength"
  | "cardio"
  | "mobility"
  | "core"
  | "streak_saver"
  | "warmup"
  | "cooldown";

export type OkrMetricType =
  | "weight"
  | "strength_weight"
  | "reps"
  | "pace_sec"
  | "who_minutes"
  | "streak_days";

export type OkrPacingStatus = "ahead" | "on_track" | "behind" | "achieved";

export interface MorningModalityInput {
  rampModeEnabled: boolean;
  rampCompletedMornings: number;
  sleepHours: number | null;
  hrv: number | null;
  baselineHrv: number | null;
  weeklyIntensityMins: number;
  weeklyStrengthCount: number;
  recentSkills?: string[];
  recentBuckets?: string[];
  recentMuscleGroups?: string[];
  targetWeeklyIntensityMins?: number;
  targetWeeklyStrengthCount?: number;
}

export interface MorningModalityDecision {
  skill: SkillName;
  bucket: Exclude<VideoBucket, "warmup" | "cooldown">;
  reason: string;
  downgradedForRecovery: boolean;
  maxDurationMin: number;
}

export interface BenchmarkLike {
  exerciseName: string;
  category: string;
  metricValue: number;
  reps?: number | null;
  rpe: number | null;
  recordedAt: string;
}

export interface ProgressiveOverloadDecision {
  recommendation: "progress" | "deload_mobility" | "maintain";
  weightDeltaLbs: number;
  tierDelta: -1 | 0 | 1;
  suggestedSkill?: SkillName;
  exerciseName?: string;
  reason: string;
}

export interface ObjectiveLike {
  id: string;
  title: string;
  startDate: string;
  targetDate: string;
  status: string;
}

export interface KeyResultLike {
  id: string;
  label: string;
  metricType: string;
  baselineValue: number;
  currentValue: number;
  targetValue: number;
  unit: string;
}

export interface KeyResultPacing {
  id: string;
  label: string;
  percentComplete: number;
  achieved: boolean;
}

export interface OkrPacingResult {
  objectiveId: string;
  percentComplete: number;
  expectedPacePercent: number;
  status: OkrPacingStatus;
  keyResults: KeyResultPacing[];
}

export interface ActivityLogLike {
  id: string;
  localDate: string;
  startedAt: Date | string | null;
  source: string;
  category: string;
  durationSec: number;
  garminActivityId: string | null;
}

export interface StreakStateLike {
  currentStreak: number;
  longestStreak: number;
  streakFreezes: number;
  lastActiveDate: string | null;
  restDayDate: string | null;
}

export interface StreakResult {
  currentStreak: number;
  longestStreak: number;
  streakFreezes: number;
  lastActiveDate: string | null;
  freezeConsumed: boolean;
  freezeEarned: boolean;
}

export interface VideoLike {
  id: string;
  youtubeId: string;
  channelName: string;
  title: string;
  bucket: string;
  difficultyTier: number;
  durationSec: number;
  lastPlayedAt: Date | string | null;
}

export interface SessionSelectionOptions {
  bucket: string;
  difficultyTier?: number;
  targetDurationSec: number;
  now?: Date;
  excludeDays?: number;
}

export interface SelectedSessionVideos<T extends VideoLike = VideoLike> {
  warmup: T | null;
  main: T[];
  cooldown: T | null;
  totalDurationSec: number;
  usedFallbackForFreshness: boolean;
}

export interface SessionLike {
  scheduledDate: string;
  status: string;
}

export interface NudgeAppStateLike {
  restDayDate: string | null;
  deferredToEveningDate: string | null;
  lastActiveDate: string | null;
}

const SORENESS_PATTERN =
  /\b(sore|soreness|pain|painful|fatigu(e|ed)|exhaust(ed|ing)|tight|tightness|ache|aching|strain|strained|tweak(ed)?|injur(y|ed)|heavy legs)\b/i;

function formatPartsDate(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

function parseIsoDateUtcNoon(isoDate: string): Date {
  const [y, m, d] = isoDate.split("-").map((v) => Number.parseInt(v, 10));
  return new Date(Date.UTC(y, (m || 1) - 1, d || 1, 12, 0, 0));
}

export function getEasternDateString(
  date: Date = new Date(),
  timeZone: string = getTimezone()
): string {
  return formatPartsDate(date, timeZone);
}

export function addDaysToIsoDate(isoDate: string, days: number): string {
  const dt = parseIsoDateUtcNoon(isoDate);
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export function daysBetweenIsoDates(fromIso: string, toIso: string): number {
  const fromMs = parseIsoDateUtcNoon(fromIso).getTime();
  const toMs = parseIsoDateUtcNoon(toIso).getTime();
  return Math.round((toMs - fromMs) / 86_400_000);
}

export function getEasternWeekStart(
  date: Date = new Date(),
  timeZone: string = getTimezone()
): string {
  const todayEt = getEasternDateString(date, timeZone);
  const dt = parseIsoDateUtcNoon(todayEt);
  const day = dt.getUTCDay(); // 0=Sun..6=Sat
  const daysSinceMonday = (day + 6) % 7;
  dt.setUTCDate(dt.getUTCDate() - daysSinceMonday);
  return dt.toISOString().slice(0, 10);
}

export function parseIsoDurationToSeconds(iso: string): number {
  const match =
    /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(iso.trim());
  if (!match) {
    return 0;
  }
  const days = Number.parseInt(match[1] ?? "0", 10);
  const hours = Number.parseInt(match[2] ?? "0", 10);
  const minutes = Number.parseInt(match[3] ?? "0", 10);
  const seconds = Number.parseInt(match[4] ?? "0", 10);
  return days * 86_400 + hours * 3_600 + minutes * 60 + seconds;
}

function getHrvDropRatio(
  hrv: number | null,
  baselineHrv: number | null
): number | null {
  if (hrv === null || baselineHrv === null || baselineHrv <= 0) {
    return null;
  }
  return (baselineHrv - hrv) / baselineHrv;
}

export function selectMorningModality(
  input: MorningModalityInput
): MorningModalityDecision {
  const targetIntensity = input.targetWeeklyIntensityMins ?? 150;
  const targetStrength = input.targetWeeklyStrengthCount ?? 2;
  const rampActive = input.rampModeEnabled && input.rampCompletedMornings < 7;
  const lastSkill = input.recentSkills?.[0] ?? null;

  const lowSleep = input.sleepHours !== null && input.sleepHours < 6.0;
  const hrvDrop = getHrvDropRatio(input.hrv, input.baselineHrv);
  const lowHrv = hrvDrop !== null && hrvDrop >= 0.15;

  if (lowSleep || lowHrv) {
    const reasons: string[] = [];
    if (lowSleep && input.sleepHours !== null) {
      reasons.push(`sleep was ${input.sleepHours.toFixed(1)}h (< 6.0h)`);
    }
    if (lowHrv && hrvDrop !== null) {
      reasons.push(
        `HRV dropped ${Math.round(hrvDrop * 100)}% below baseline (>= 15%)`
      );
    }
    return {
      skill: "mobility-recovery",
      bucket: "mobility",
      reason: `Downgraded to mobility recovery because ${reasons.join(" and ")}.`,
      downgradedForRecovery: true,
      maxDurationMin: rampActive ? 10 : 20,
    };
  }

  if (rampActive) {
    const pickMobility = lastSkill === "streak-saver";
    return {
      skill: pickMobility ? "mobility-recovery" : "streak-saver",
      bucket: pickMobility ? "mobility" : "streak_saver",
      reason: `2-week ramp active (${input.rampCompletedMornings}/7 completed mornings): keeping sessions to 10m max to lock in the morning habit.`,
      downgradedForRecovery: false,
      maxDurationMin: 10,
    };
  }

  const strengthGap = Math.max(0, targetStrength - input.weeklyStrengthCount);
  const cardioGap = Math.max(0, targetIntensity - input.weeklyIntensityMins);
  const lastMuscleGroup = input.recentMuscleGroups?.[0] ?? null;
  const repeatedStrength =
    lastSkill === "morning-strength" || input.recentBuckets?.[0] === "strength";

  if (strengthGap > 0 && !repeatedStrength) {
    return {
      skill: "morning-strength",
      bucket: "strength",
      reason: `Prioritizing strength (${input.weeklyStrengthCount}/${targetStrength} weekly sessions done)${lastMuscleGroup ? `, rotating off ${lastMuscleGroup}` : ""}.`,
      downgradedForRecovery: false,
      maxDurationMin: 35,
    };
  }

  if (cardioGap > 0 && lastSkill !== "morning-cardio") {
    return {
      skill: "morning-cardio",
      bucket: "cardio",
      reason: `Closing WHO weekly intensity gap (${input.weeklyIntensityMins}/${targetIntensity} mins, ${cardioGap} mins remaining).`,
      downgradedForRecovery: false,
      maxDurationMin: 30,
    };
  }

  if (repeatedStrength && lastSkill !== "core-stability") {
    return {
      skill: "core-stability",
      bucket: "core",
      reason: "Avoiding back-to-back strength days with core stability work.",
      downgradedForRecovery: false,
      maxDurationMin: 20,
    };
  }

  if (lastSkill !== "mobility-recovery") {
    return {
      skill: "mobility-recovery",
      bucket: "mobility",
      reason: "Weekly targets are covered or recent sessions were intense; scheduling active mobility.",
      downgradedForRecovery: false,
      maxDurationMin: 20,
    };
  }

  return {
    skill: "core-stability",
    bucket: "core",
    reason: "Alternating recovery and trunk stability for balanced progression.",
    downgradedForRecovery: false,
    maxDurationMin: 20,
  };
}

export function evaluateProgressiveOverload(
  benchmarks: BenchmarkLike[],
  recentHrv: number | null,
  baselineHrv: number | null,
  recentNotes: string[] = []
): ProgressiveOverloadDecision {
  const hrvDrop = getHrvDropRatio(recentHrv, baselineHrv);
  const highRpe = benchmarks.some((b) => b.rpe !== null && b.rpe >= 9);
  const hasSorenessNote = recentNotes.some((n) => SORENESS_PATTERN.test(n));

  if (hrvDrop !== null && hrvDrop >= 0.15 && highRpe && hasSorenessNote) {
    return {
      recommendation: "deload_mobility",
      weightDeltaLbs: 0,
      tierDelta: -1,
      suggestedSkill: "mobility-recovery",
      reason: `Deload triggered: HRV down ${Math.round(hrvDrop * 100)}%, recent RPE >= 9, and soreness/fatigue noted.`,
    };
  }

  const strengthBenchmarks = [...benchmarks]
    .filter((b) => b.category === "strength" && b.rpe !== null)
    .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));

  // Group by normalized exercise name so two consecutive easy sessions on the same lift progress.
  const byExercise = new Map<string, BenchmarkLike[]>();
  for (const item of strengthBenchmarks) {
    const key = item.exerciseName.trim().toLowerCase();
    const list = byExercise.get(key) ?? [];
    list.push(item);
    byExercise.set(key, list);
  }

  for (const list of byExercise.values()) {
    if (list.length >= 2 && list[0].rpe !== null && list[1].rpe !== null) {
      if (list[0].rpe <= 6 && list[1].rpe <= 6) {
        return {
          recommendation: "progress",
          weightDeltaLbs: 5,
          tierDelta: 1,
          suggestedSkill: "morning-strength",
          exerciseName: list[0].exerciseName,
          reason: `${list[0].exerciseName} logged RPE <= 6 for 2 consecutive sessions (${list[1].rpe}, ${list[0].rpe}); ready to add +5 lbs or move up a tier.`,
        };
      }
    }
  }

  // Fallback check if caller supplied two distinct consecutive low-RPE strength entries
  if (
    strengthBenchmarks.length >= 2 &&
    strengthBenchmarks[0].rpe !== null &&
    strengthBenchmarks[1].rpe !== null &&
    strengthBenchmarks[0].rpe <= 6 &&
    strengthBenchmarks[1].rpe <= 6
  ) {
    return {
      recommendation: "progress",
      weightDeltaLbs: 5,
      tierDelta: 1,
      suggestedSkill: "morning-strength",
      exerciseName: strengthBenchmarks[0].exerciseName,
      reason: "Two consecutive strength sessions logged RPE <= 6; ready to progress (+5 lbs or next difficulty tier).",
    };
  }

  return {
    recommendation: "maintain",
    weightDeltaLbs: 0,
    tierDelta: 0,
    reason: "Current load and recovery are well matched; keep building consistency.",
  };
}

function computeSingleKeyResultPercent(kr: KeyResultLike): number {
  const { baselineValue, currentValue, targetValue } = kr;
  if (targetValue === baselineValue) {
    return currentValue === targetValue ? 100 : 0;
  }

  const decreasing = targetValue < baselineValue;
  const raw = decreasing
    ? ((baselineValue - currentValue) / (baselineValue - targetValue)) * 100
    : ((currentValue - baselineValue) / (targetValue - baselineValue)) * 100;

  if (!Number.isFinite(raw)) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round(raw * 10) / 10));
}

export function computeOkrPacing(
  objective: ObjectiveLike,
  keyResults: KeyResultLike[],
  now: Date = new Date()
): OkrPacingResult {
  const krPacing: KeyResultPacing[] = keyResults.map((kr) => {
    const pct = computeSingleKeyResultPercent(kr);
    return {
      id: kr.id,
      label: kr.label,
      percentComplete: pct,
      achieved: pct >= 100,
    };
  });

  const percentComplete =
    krPacing.length > 0
      ? Math.round(
          (krPacing.reduce((sum, kr) => sum + kr.percentComplete, 0) /
            krPacing.length) *
            10
        ) / 10
      : objective.status === "achieved"
        ? 100
        : 0;

  const todayEt = getEasternDateString(now);
  const totalDays = daysBetweenIsoDates(objective.startDate, objective.targetDate);
  let expectedPacePercent = 100;
  if (totalDays > 0) {
    const elapsedDays = daysBetweenIsoDates(objective.startDate, todayEt);
    expectedPacePercent = Math.max(
      0,
      Math.min(100, Math.round((elapsedDays / totalDays) * 1000) / 10)
    );
  } else if (daysBetweenIsoDates(objective.startDate, todayEt) < 0) {
    expectedPacePercent = 0;
  }

  let status: OkrPacingStatus;
  if (objective.status === "achieved" || percentComplete >= 100) {
    status = "achieved";
  } else if (percentComplete - expectedPacePercent >= 5) {
    status = "ahead";
  } else if (percentComplete - expectedPacePercent <= -10) {
    status = "behind";
  } else {
    status = "on_track";
  }

  return {
    objectiveId: objective.id,
    percentComplete,
    expectedPacePercent,
    status,
    keyResults: krPacing,
  };
}

function toTimestampMs(value: Date | string | null): number | null {
  if (!value) {
    return null;
  }
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Matches a Garmin activity against unmerged completed YouTube activity logs on the same ET date.
 * When `garminStartTime` is supplied, requires a log `startedAt` within ±`windowMinutes`.
 * When `garminStartTime` is null/absent, falls back to the first unmerged `youtube` log on `localDate`.
 */
export function findOverlappingSessionLog<T extends ActivityLogLike>(
  garminStartTime: Date | string | null | undefined,
  localDate: string,
  existingLogs: T[],
  windowMinutes = 45
): T | null {
  const candidates = existingLogs.filter(
    (log) =>
      log.source === "youtube" &&
      log.localDate === localDate &&
      !log.garminActivityId
  );

  if (candidates.length === 0) {
    return null;
  }

  const garminMs = toTimestampMs(garminStartTime ?? null);
  if (garminMs === null) {
    return candidates[0];
  }

  const maxDiffMs = windowMinutes * 60_000;
  let bestMatch: T | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;

  for (const log of candidates) {
    const logMs = toTimestampMs(log.startedAt);
    if (logMs === null) {
      continue;
    }
    const diff = Math.abs(garminMs - logMs);
    if (diff <= maxDiffMs && diff < bestDiff) {
      bestDiff = diff;
      bestMatch = log;
    }
  }

  return bestMatch;
}

export function computeNextStreak(
  appState: StreakStateLike,
  localDate: string,
  qualified: boolean
): StreakResult {
  if (!qualified) {
    return {
      currentStreak: appState.currentStreak,
      longestStreak: appState.longestStreak,
      streakFreezes: appState.streakFreezes,
      lastActiveDate: appState.lastActiveDate,
      freezeConsumed: false,
      freezeEarned: false,
    };
  }

  if (appState.lastActiveDate === localDate) {
    return {
      currentStreak: appState.currentStreak,
      longestStreak: Math.max(appState.longestStreak, appState.currentStreak),
      streakFreezes: appState.streakFreezes,
      lastActiveDate: appState.lastActiveDate,
      freezeConsumed: false,
      freezeEarned: false,
    };
  }

  let nextStreak = 1;
  let nextFreezes = appState.streakFreezes;
  let freezeConsumed = false;

  if (appState.lastActiveDate) {
    const gap = daysBetweenIsoDates(appState.lastActiveDate, localDate);
    const yesterday = addDaysToIsoDate(localDate, -1);

    if (gap <= 0) {
      return {
        currentStreak: appState.currentStreak,
        longestStreak: Math.max(appState.longestStreak, appState.currentStreak),
        streakFreezes: appState.streakFreezes,
        lastActiveDate: appState.lastActiveDate,
        freezeConsumed: false,
        freezeEarned: false,
      };
    } else if (gap === 1) {
      nextStreak = appState.currentStreak + 1;
    } else if (gap === 2 && appState.restDayDate === yesterday) {
      nextStreak = appState.currentStreak + 1;
    } else if (gap === 2 && nextFreezes > 0) {
      nextStreak = appState.currentStreak + 1;
      nextFreezes -= 1;
      freezeConsumed = true;
    } else {
      nextStreak = 1;
    }
  }

  let freezeEarned = false;
  if (nextStreak > 0 && nextStreak % 7 === 0 && nextFreezes < 2) {
    nextFreezes += 1;
    freezeEarned = true;
  }

  return {
    currentStreak: nextStreak,
    longestStreak: Math.max(appState.longestStreak, nextStreak),
    streakFreezes: nextFreezes,
    lastActiveDate: localDate,
    freezeConsumed,
    freezeEarned,
  };
}

function pickFromPool<T extends VideoLike>(
  pool: T[],
  cutoffMs: number,
  targetDurationSec: number,
  preferredTier?: number
): { video: T | null; usedFallback: boolean } {
  if (pool.length === 0) {
    return { video: null, usedFallback: false };
  }

  const fresh = pool.filter((v) => {
    const playedMs = toTimestampMs(v.lastPlayedAt);
    return playedMs === null || playedMs < cutoffMs;
  });

  const usedFallback = fresh.length === 0;
  const working = fresh.length > 0 ? [...fresh] : [...pool];

  working.sort((a, b) => {
    if (preferredTier !== undefined) {
      const tierDiffA = Math.abs(a.difficultyTier - preferredTier);
      const tierDiffB = Math.abs(b.difficultyTier - preferredTier);
      if (tierDiffA !== tierDiffB) {
        return tierDiffA - tierDiffB;
      }
    }
    const durDiffA = Math.abs(a.durationSec - targetDurationSec);
    const durDiffB = Math.abs(b.durationSec - targetDurationSec);
    if (durDiffA !== durDiffB) {
      return durDiffA - durDiffB;
    }
    const playedA = toTimestampMs(a.lastPlayedAt) ?? 0;
    const playedB = toTimestampMs(b.lastPlayedAt) ?? 0;
    return playedA - playedB;
  });

  return { video: working[0] ?? null, usedFallback };
}

export function selectFreshVideosForSession<T extends VideoLike>(
  videos: T[],
  options: SessionSelectionOptions
): SelectedSessionVideos<T> {
  const now = options.now ?? new Date();
  const excludeDays = options.excludeDays ?? 21;
  const cutoffMs = now.getTime() - excludeDays * 86_400_000;
  const preferredTier = options.difficultyTier;

  const isShortSession =
    options.bucket === "streak_saver" || options.targetDurationSec <= 720;

  const warmupPool = videos.filter((v) => v.bucket === "warmup");
  const cooldownPool = videos.filter((v) => v.bucket === "cooldown");
  const mainPool = videos.filter((v) => v.bucket === options.bucket);

  let usedFallback = false;

  const warmupPick = isShortSession
    ? { video: null, usedFallback: false }
    : pickFromPool(warmupPool, cutoffMs, 300);
  const cooldownPick = isShortSession
    ? { video: null, usedFallback: false }
    : pickFromPool(cooldownPool, cutoffMs, 300);

  if (warmupPick.usedFallback || cooldownPick.usedFallback) {
    usedFallback = true;
  }

  const fixedSec =
    (warmupPick.video?.durationSec ?? 0) +
    (cooldownPick.video?.durationSec ?? 0);
  const remainingTargetSec = Math.max(300, options.targetDurationSec - fixedSec);

  const selectedMain: T[] = [];
  const firstMain = pickFromPool(
    mainPool,
    cutoffMs,
    remainingTargetSec,
    preferredTier
  );
  if (firstMain.usedFallback) {
    usedFallback = true;
  }
  if (firstMain.video) {
    selectedMain.push(firstMain.video);
    const leftAfterFirst = remainingTargetSec - firstMain.video.durationSec;
    if (!isShortSession && leftAfterFirst >= 480) {
      const remainingPool = mainPool.filter(
        (v) => v.id !== firstMain.video?.id
      );
      const secondMain = pickFromPool(
        remainingPool,
        cutoffMs,
        leftAfterFirst,
        preferredTier
      );
      if (secondMain.video && secondMain.video.durationSec <= leftAfterFirst + 300) {
        selectedMain.push(secondMain.video);
        if (secondMain.usedFallback) {
          usedFallback = true;
        }
      }
    }
  }

  const totalDurationSec =
    (warmupPick.video?.durationSec ?? 0) +
    selectedMain.reduce((sum, v) => sum + v.durationSec, 0) +
    (cooldownPick.video?.durationSec ?? 0);

  return {
    warmup: warmupPick.video,
    main: selectedMain,
    cooldown: cooldownPick.video,
    totalDurationSec,
    usedFallbackForFreshness: usedFallback,
  };
}

export function shouldFireFiveMinNudge(
  session: SessionLike | null | undefined,
  appState: NudgeAppStateLike,
  todayEt: string
): boolean {
  if (appState.restDayDate === todayEt) return false;
  if (appState.deferredToEveningDate === todayEt) return false;
  if (appState.lastActiveDate === todayEt) return false;
  if (!session || session.scheduledDate !== todayEt) return true;
  return session.status === "pending";
}

export function shouldFireLastCall(
  todayActiveMins: number,
  session: SessionLike | null | undefined,
  appState: NudgeAppStateLike,
  todayEt: string
): boolean {
  if (appState.restDayDate === todayEt) return false;
  if (appState.lastActiveDate === todayEt) return false;
  if (todayActiveMins >= 15) return false;
  if (session && session.scheduledDate === todayEt && session.status === "completed") {
    return false;
  }
  return true;
}

export function isGarminSyncStale(
  lastSyncAt: Date | string | null | undefined,
  now: Date = new Date(),
  maxAgeMinutes = 30
): boolean {
  const syncMs = toTimestampMs(lastSyncAt ?? null);
  if (syncMs === null) {
    return true;
  }
  return now.getTime() - syncMs > maxAgeMinutes * 60_000;
}
