import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, desc, eq, gte, inArray, lt, ne, or, isNull } from "drizzle-orm";
import { ensureAppStateRow, getDb, type PathFitDb } from "../db";
import {
  activityLogs,
  appState,
  benchmarks,
  chatMessages,
  keyResults,
  objectives,
  scheduleRuns,
  workoutSessions,
} from "../db/schema";
import { getActiveMinutesForDate } from "../lib/activity-stats";
import {
  addDaysToIsoDate,
  computeOkrPacing,
  daysBetweenIsoDates,
  evaluateProgressiveOverload,
  isGarminSyncStale,
  selectFreshVideosForSession,
  selectMorningModality,
  shouldFireFiveMinNudge,
  shouldFireLastCall,
  type MorningModalityDecision,
} from "../lib/coaching-rules";
import { generateCoachReply } from "../lib/coach-llm";
import { buildCoachSystemPrompt } from "../lib/coach-prompt";
import { getGarminKeyExpiresAt, getTimezone } from "../lib/env";
import {
  syncGarminDaily,
  type SyncGarminOptions,
} from "../lib/garmin-client";
import {
  sendZeroPhiNotification,
  type SendNotificationOptions,
} from "../lib/notifier";
import {
  createWorkoutSession,
  listEnabledChannelVideos,
  type HydratedSession,
  type SessionSlot,
} from "../lib/session-service";
import {
  refreshYouTubeCatalog,
  type YouTubeRefreshOptions,
  type YouTubeRefreshResult,
} from "../lib/youtube-catalog";

export const SCHEDULE_IDS = [
  "morning_dispatch",
  "five_min_nudge",
  "daytime_sweep",
  "evening_retry",
  "last_call",
  "night_prep",
  "sunday_review",
  "garmin_key_expiry",
] as const;

export type ScheduleId = (typeof SCHEDULE_IDS)[number];

export interface LocalClockParts {
  localDate: string;
  weekday: string;
  hour: number;
  minute: number;
  minutesOfDay: number;
}

export interface SlotRunOutcome {
  scheduleId: ScheduleId;
  localDate: string;
  status: "completed" | "skipped" | "failed" | "already_handled" | "dry_run";
  sessionId?: string | null;
  secondarySessionId?: string | null;
  notified?: boolean;
  errorCode?: string;
}

export interface TickRunResult {
  now: string;
  timeZone: string;
  localDate: string;
  minutesOfDay: number;
  dryRun: boolean;
  dueSlots: ScheduleId[];
  results: SlotRunOutcome[];
}

export interface RunPathfitTickOptions {
  now?: Date;
  slot?: ScheduleId;
  dryRun?: boolean;
  timeZone?: string;
  garminOptions?: SyncGarminOptions;
  youtubeOptions?: YouTubeRefreshOptions;
  notifierOptions?: SendNotificationOptions;
}

const STALE_RUNNING_MS = 10 * 60 * 1000;
const KEY_EXPIRY_WARNING_DAYS = 14;
const MAX_ERROR_CODE_LEN = 80;
const MAX_CHAT_CONTENT_LEN = 8000;
const COACH_CONVERSATION_ID = "coach-default";

interface ScheduleWindow {
  id: ScheduleId;
  startMinute: number;
  endMinute: number;
  weekday?: string;
}

const SCHEDULE_WINDOWS: readonly ScheduleWindow[] = [
  { id: "morning_dispatch", startMinute: 6 * 60 + 45, endMinute: 7 * 60 + 4 }, // 06:45-07:04
  { id: "five_min_nudge", startMinute: 7 * 60 + 5, endMinute: 7 * 60 + 59 }, // 07:05-07:59
  { id: "daytime_sweep", startMinute: 17 * 60 + 30, endMinute: 17 * 60 + 44 }, // 17:30-17:44
  { id: "evening_retry", startMinute: 17 * 60 + 45, endMinute: 19 * 60 + 59 }, // 17:45-19:59
  { id: "last_call", startMinute: 20 * 60 + 30, endMinute: 21 * 60 + 29 }, // 20:30-21:29
  { id: "night_prep", startMinute: 21 * 60 + 30, endMinute: 22 * 60 + 59 }, // 21:30-22:59
  {
    id: "sunday_review",
    startMinute: 18 * 60,
    endMinute: 21 * 60,
    weekday: "Sun",
  }, // Sun 18:00-21:00
];

const GARMIN_KEY_EXPIRY_START_MINUTE = 6 * 60 + 45;

/**
 * Evaluates DST-aware local calendar date, weekday, and wall-clock hour/minute.
 */
export function getLocalClockParts(
  now: Date,
  timeZone: string = getTimezone()
): LocalClockParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);

  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const rawHour = Number.parseInt(
    parts.find((p) => p.type === "hour")?.value ?? "0",
    10
  );
  const rawMinute = Number.parseInt(
    parts.find((p) => p.type === "minute")?.value ?? "0",
    10
  );
  const hour = Number.isFinite(rawHour) ? rawHour % 24 : 0;
  const minute = Number.isFinite(rawMinute) ? rawMinute : 0;

  return {
    localDate: `${year}-${month}-${day}`,
    weekday,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
  };
}

/**
 * Returns all schedule IDs whose wall-clock window matches `clock`.
 */
export function getDueSchedulesForClock(clock: LocalClockParts): ScheduleId[] {
  const due: ScheduleId[] = [];
  for (const win of SCHEDULE_WINDOWS) {
    if (win.weekday && win.weekday !== clock.weekday) {
      continue;
    }
    if (
      clock.minutesOfDay >= win.startMinute &&
      clock.minutesOfDay <= win.endMinute
    ) {
      due.push(win.id);
    }
  }
  if (clock.minutesOfDay >= GARMIN_KEY_EXPIRY_START_MINUTE) {
    due.push("garmin_key_expiry");
  }
  return due;
}

/**
 * Sanitizes errors to a bounded token (<= 80 chars, safe charset only).
 * Never returns raw err.message, URLs, tokens, or PHI.
 */
export function sanitizeErrorCode(err: unknown): string {
  const raw = err instanceof Error ? err.name : "UnknownError";
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, MAX_ERROR_CODE_LEN);
  return cleaned || "UnknownError";
}

function claimScheduleSlot(
  db: PathFitDb,
  scheduleId: ScheduleId,
  localDate: string,
  now: Date
): boolean {
  const inserted = db
    .insert(scheduleRuns)
    .values({
      scheduleId,
      localDate,
      status: "running",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({
      target: [scheduleRuns.scheduleId, scheduleRuns.localDate],
    })
    .returning({ scheduleId: scheduleRuns.scheduleId })
    .all();

  if (inserted.length > 0) {
    return true;
  }

  const staleCutoff = new Date(now.getTime() - STALE_RUNNING_MS);
  const reclaimed = db
    .update(scheduleRuns)
    .set({ status: "running", updatedAt: now, errorCode: null })
    .where(
      and(
        eq(scheduleRuns.scheduleId, scheduleId),
        eq(scheduleRuns.localDate, localDate),
        eq(scheduleRuns.status, "running"),
        lt(scheduleRuns.updatedAt, staleCutoff)
      )
    )
    .returning({ scheduleId: scheduleRuns.scheduleId })
    .all();

  return reclaimed.length > 0;
}

function finalizeScheduleSlot(
  db: PathFitDb,
  scheduleId: ScheduleId,
  localDate: string,
  update: {
    status: "completed" | "skipped" | "failed";
    sessionId?: string | null;
    secondarySessionId?: string | null;
    notifiedAt?: Date | null;
    errorCode?: string | null;
    now: Date;
  }
): void {
  db.update(scheduleRuns)
    .set({
      status: update.status,
      sessionId: update.sessionId ?? null,
      secondarySessionId: update.secondarySessionId ?? null,
      notifiedAt: update.notifiedAt ?? null,
      errorCode: update.errorCode ?? null,
      updatedAt: update.now,
    })
    .where(
      and(
        eq(scheduleRuns.scheduleId, scheduleId),
        eq(scheduleRuns.localDate, localDate)
      )
    )
    .run();
}

function saveCoachNote(
  db: PathFitDb,
  content: string,
  now: Date,
  conversationId: string = COACH_CONVERSATION_ID
): void {
  const safeContent = content.trim().slice(0, MAX_CHAT_CONTENT_LEN);
  if (!safeContent) {
    return;
  }
  db.insert(chatMessages)
    .values({
      id: `msg-tick-${randomUUID()}`,
      conversationId,
      role: "assistant",
      content: safeContent,
      proposedActionJson: null,
      actionStatus: "none",
      createdAt: now,
    })
    .run();
}

const OLLAMA_TICK_TIMEOUT_MS = 15_000;

/**
 * Deterministic calm Stoic note formatter.
 */
function formatCoachNote(
  kind: "morning_dispatch" | "evening_retry" | "night_prep" | "sunday_review",
  details: {
    todayEt: string;
    decision?: MorningModalityDecision;
    sessionUrl?: string;
    streakSaverUrl?: string;
    reauthNeeded?: boolean;
    summaryLines?: string[];
  }
): string {
  if (kind === "morning_dispatch" && details.decision) {
    const parts = [
      `Morning session ready (${details.decision.skill}, up to ${details.decision.maxDurationMin} min).`,
      details.decision.reason,
      details.sessionUrl ? `Start here: ${details.sessionUrl}` : "",
      "Reply \"tonight\" anytime to shift this window to the evening.",
      details.reauthNeeded
        ? "Garmin sync needs a fresh API key in Keychain when convenient."
        : "",
    ];
    return parts.filter(Boolean).join(" ");
  }

  if (kind === "evening_retry" && details.decision) {
    const parts = [
      `Evening window open (${details.decision.skill}, up to ${details.decision.maxDurationMin} min).`,
      details.sessionUrl ? `Full option: ${details.sessionUrl}` : "",
      details.streakSaverUrl ? `10-min reset: ${details.streakSaverUrl}` : "",
      "Zero guilt — pick what fits tonight.",
      details.reauthNeeded
        ? "Garmin sync needs a fresh API key in Keychain when convenient."
        : "",
    ];
    return parts.filter(Boolean).join(" ");
  }

  if (kind === "night_prep" && details.decision) {
    const gearHint =
      details.decision.bucket === "strength"
        ? "Stage your dumbbells/kettlebell and clear floor space."
        : details.decision.bucket === "mobility"
          ? "Set out your mat for calm morning mobility."
          : "Stage comfortable shoes, water, and open floor space.";
    return `Tomorrow (${details.decision.skill}): ${gearHint}`;
  }

  return (details.summaryLines ?? []).join("\n");
}

/**
 * Optionally phrases morning, evening rescue, or Sunday review notes via strictly
 * loopback-only local Ollama. Never sends secrets, emails, or session IDs into
 * the prompt, injects exact local URLs/facts in TS afterward, and falls back
 * cleanly to the deterministic Stoic note whenever Ollama is off or unavailable.
 */
async function buildOptionalCoachNote(
  kind: "morning_dispatch" | "evening_retry" | "sunday_review",
  details: {
    todayEt: string;
    decision?: MorningModalityDecision;
    sessionUrl?: string;
    streakSaverUrl?: string;
    reauthNeeded?: boolean;
    summaryLines?: string[];
    compactSummary: string;
  }
): Promise<string> {
  const fallback = formatCoachNote(kind, details);
  const mode =
    kind === "morning_dispatch"
      ? "morning"
      : kind === "evening_retry"
        ? "rescue"
        : "sunday";

  const llmRes = await generateCoachReply({
    systemPrompt: buildCoachSystemPrompt(mode),
    messages: [{ role: "user", content: details.compactSummary }],
    format: "text",
    timeoutMs: OLLAMA_TICK_TIMEOUT_MS,
  });

  if (!llmRes.ok || !llmRes.text.trim()) {
    return fallback;
  }

  const prose = llmRes.text.trim();
  if (kind === "morning_dispatch") {
    const tail = [
      details.sessionUrl ? `Start here: ${details.sessionUrl}` : "",
      details.reauthNeeded
        ? "Garmin sync needs a fresh API key in Keychain when convenient."
        : "",
    ].filter(Boolean);
    return tail.length > 0 ? `${prose} ${tail.join(" ")}` : prose;
  }

  if (kind === "evening_retry") {
    const tail = [
      details.sessionUrl ? `Full option: ${details.sessionUrl}` : "",
      details.streakSaverUrl ? `10-min reset: ${details.streakSaverUrl}` : "",
      details.reauthNeeded
        ? "Garmin sync needs a fresh API key in Keychain when convenient."
        : "",
    ].filter(Boolean);
    return tail.length > 0 ? `${prose} ${tail.join(" ")}` : prose;
  }

  const factFooter = (details.summaryLines ?? []).join("\n");
  return factFooter ? `${prose}\n\n${factFooter}` : prose;
}

function buildRecommendationForState(
  db: PathFitDb,
  state: typeof appState.$inferSelect
): MorningModalityDecision {
  const recentSessions = db
    .select({ skillUsed: workoutSessions.skillUsed })
    .from(workoutSessions)
    .orderBy(
      desc(workoutSessions.scheduledDate),
      desc(workoutSessions.createdAt)
    )
    .limit(5)
    .all();

  return selectMorningModality({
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
}

async function findOrCreateSlotSession(
  db: PathFitDb,
  params: {
    scheduledDate: string;
    slot: SessionSlot;
    skillUsed: string;
    bucket: string;
    targetDurationSec: number;
    difficultyTier?: number;
    now: Date;
  }
): Promise<{ id: string }> {
  const existing = db
    .select({ id: workoutSessions.id })
    .from(workoutSessions)
    .where(
      and(
        eq(workoutSessions.scheduledDate, params.scheduledDate),
        eq(workoutSessions.slot, params.slot)
      )
    )
    .orderBy(desc(workoutSessions.createdAt))
    .limit(1)
    .get();

  if (existing) {
    return existing;
  }

  const allVideos = listEnabledChannelVideos(db);
  const picked = selectFreshVideosForSession(allVideos, {
    bucket: params.bucket,
    difficultyTier: params.difficultyTier,
    targetDurationSec: params.targetDurationSec,
    now: params.now,
  });

  const created: HydratedSession = await createWorkoutSession(db, {
    scheduledDate: params.scheduledDate,
    slot: params.slot,
    skillUsed: params.skillUsed,
    warmupVideoId: picked.warmup?.id ?? null,
    mainVideoIds: picked.main.map((v) => v.id),
    cooldownVideoId: picked.cooldown?.id ?? null,
    status: "pending",
  });

  return { id: created.id };
}

function getLatestSessionForDate(db: PathFitDb, todayEt: string) {
  return (
    db
      .select({
        id: workoutSessions.id,
        scheduledDate: workoutSessions.scheduledDate,
        status: workoutSessions.status,
      })
      .from(workoutSessions)
      .where(eq(workoutSessions.scheduledDate, todayEt))
      .orderBy(desc(workoutSessions.createdAt))
      .limit(1)
      .get() ?? null
  );
}

function hasCompletedSessionForDate(db: PathFitDb, todayEt: string): boolean {
  const completed = db
    .select({ id: workoutSessions.id })
    .from(workoutSessions)
    .where(
      and(
        eq(workoutSessions.scheduledDate, todayEt),
        eq(workoutSessions.status, "completed")
      )
    )
    .limit(1)
    .get();
  return Boolean(completed);
}

function wasNotified(result: { sent: number }): boolean {
  return result.sent > 0;
}

function formatYouTubeCatalogNote(refresh: YouTubeRefreshResult): string {
  if (refresh.status === "skipped") {
    return "YouTube catalog refresh skipped (not configured).";
  }
  if (refresh.status === "error") {
    const safeReason =
      refresh.reason === "YouTube API quota exceeded"
        ? "quota exceeded"
        : refresh.reason === "YouTube API request forbidden"
          ? "access forbidden"
          : "request error";
    return `YouTube catalog refresh paused (${safeReason}); +${refresh.added} added, ${refresh.updated} updated before pause.`;
  }
  return `YouTube catalog refreshed: +${refresh.added} added, ${refresh.updated} updated across ${refresh.channelsScanned} channel(s)${refresh.failedChannels > 0 ? ` (${refresh.failedChannels} skipped)` : ""}.`;
}

async function runSingleSlot(
  db: PathFitDb,
  scheduleId: ScheduleId,
  todayEt: string,
  now: Date,
  options: RunPathfitTickOptions
): Promise<SlotRunOutcome> {
  if (options.dryRun) {
    return { scheduleId, localDate: todayEt, status: "dry_run" };
  }

  let claimed = false;
  try {
    claimed = claimScheduleSlot(db, scheduleId, todayEt, now);
    if (!claimed) {
      return { scheduleId, localDate: todayEt, status: "already_handled" };
    }

    ensureAppStateRow(db);

    if (scheduleId === "morning_dispatch") {
      let state = ensureAppStateRow(db);
      if (state.restDayDate === todayEt) {
        finalizeScheduleSlot(db, scheduleId, todayEt, {
          status: "skipped",
          now,
        });
        return { scheduleId, localDate: todayEt, status: "skipped", notified: false };
      }

      let reauthNeeded = false;
      if (isGarminSyncStale(state.lastGarminSyncAt, now, 30)) {
        const syncRes = await syncGarminDaily(db, {
          ...options.garminOptions,
          now,
        });
        if (syncRes.status === "needs_reauth" && syncRes.shouldAlert) {
          reauthNeeded = true;
          await sendZeroPhiNotification(
            db,
            "garmin_reauth",
            "/",
            options.notifierOptions
          );
        }
      }

      state = ensureAppStateRow(db);
      if (state.restDayDate === todayEt) {
        finalizeScheduleSlot(db, scheduleId, todayEt, {
          status: "skipped",
          now,
        });
        return { scheduleId, localDate: todayEt, status: "skipped", notified: false };
      }

      const decision = buildRecommendationForState(db, state);
      const session = await findOrCreateSlotSession(db, {
        scheduledDate: todayEt,
        slot: "morning",
        skillUsed: decision.skill,
        bucket: decision.bucket,
        targetDurationSec: decision.maxDurationMin * 60,
        now,
      });

      const morningTargetWho =
        state.athleteProfileJson?.targetWeeklyIntensityMins ?? 150;
      const morningCompactSummary = [
        `Date: ${todayEt}.`,
        `Session: ${decision.skill}, up to ${decision.maxDurationMin} min.`,
        `Reason: ${decision.reason}`,
        `Week: WHO ${state.weeklyIntensityMins}/${morningTargetWho} min, streak ${state.currentStreak}d.`,
        state.rampModeEnabled && state.rampCompletedMornings < 7
          ? `Ramp: ${state.rampCompletedMornings}/7 mornings completed.`
          : "",
        reauthNeeded ? "Garmin key needs refresh." : "",
      ]
        .filter(Boolean)
        .join(" ");

      saveCoachNote(
        db,
        await buildOptionalCoachNote("morning_dispatch", {
          todayEt,
          decision,
          sessionUrl: `/s/${session.id}`,
          reauthNeeded,
          compactSummary: morningCompactSummary,
        }),
        now
      );

      const pushRes = await sendZeroPhiNotification(
        db,
        "morning_ready",
        `/s/${session.id}`,
        options.notifierOptions
      );
      const notified = wasNotified(pushRes);

      finalizeScheduleSlot(db, scheduleId, todayEt, {
        status: "completed",
        sessionId: session.id,
        notifiedAt: notified ? now : null,
        now,
      });
      return {
        scheduleId,
        localDate: todayEt,
        status: "completed",
        sessionId: session.id,
        notified,
      };
    }

    if (scheduleId === "five_min_nudge") {
      // Strictly 0 LLM and 0 Garmin sync.
      const state = ensureAppStateRow(db);
      const todaySession = getLatestSessionForDate(db, todayEt);

      // A-14: require an actual session scheduled for todayEt before nudging.
      if (
        !todaySession ||
        todaySession.scheduledDate !== todayEt ||
        !shouldFireFiveMinNudge(todaySession, state, todayEt)
      ) {
        finalizeScheduleSlot(db, scheduleId, todayEt, {
          status: "skipped",
          now,
        });
        return { scheduleId, localDate: todayEt, status: "skipped", notified: false };
      }

      const pushRes = await sendZeroPhiNotification(
        db,
        "nudge",
        `/s/${todaySession.id}`,
        options.notifierOptions
      );
      const notified = wasNotified(pushRes);
      finalizeScheduleSlot(db, scheduleId, todayEt, {
        status: "completed",
        sessionId: todaySession.id,
        notifiedAt: notified ? now : null,
        now,
      });
      return {
        scheduleId,
        localDate: todayEt,
        status: "completed",
        sessionId: todaySession.id,
        notified,
      };
    }

    if (scheduleId === "daytime_sweep") {
      // Strictly 0 LLM.
      const syncRes = await syncGarminDaily(db, {
        ...options.garminOptions,
        now,
      });
      let notified = false;
      if (syncRes.status === "needs_reauth" && syncRes.shouldAlert) {
        const pushRes = await sendZeroPhiNotification(
          db,
          "garmin_reauth",
          "/",
          options.notifierOptions
        );
        notified = wasNotified(pushRes);
      }

      finalizeScheduleSlot(db, scheduleId, todayEt, {
        status: "completed",
        notifiedAt: notified ? now : null,
        now,
      });
      return { scheduleId, localDate: todayEt, status: "completed", notified };
    }

    if (scheduleId === "evening_retry") {
      let state = ensureAppStateRow(db);
      let activeMinsBefore = getActiveMinutesForDate(db, todayEt);
      let wonBefore =
        activeMinsBefore >= 15 || hasCompletedSessionForDate(db, todayEt);

      if (state.restDayDate === todayEt && !wonBefore) {
        finalizeScheduleSlot(db, scheduleId, todayEt, {
          status: "skipped",
          now,
        });
        return { scheduleId, localDate: todayEt, status: "skipped", notified: false };
      }

      let reauthNeeded = false;
      if (isGarminSyncStale(state.lastGarminSyncAt, now, 30)) {
        const syncRes = await syncGarminDaily(db, {
          ...options.garminOptions,
          now,
        });
        if (syncRes.status === "needs_reauth" && syncRes.shouldAlert) {
          reauthNeeded = true;
          await sendZeroPhiNotification(
            db,
            "garmin_reauth",
            "/",
            options.notifierOptions
          );
        }
      }

      state = ensureAppStateRow(db);
      activeMinsBefore = getActiveMinutesForDate(db, todayEt);
      wonBefore =
        activeMinsBefore >= 15 || hasCompletedSessionForDate(db, todayEt);

      if (state.restDayDate === todayEt && !wonBefore) {
        finalizeScheduleSlot(db, scheduleId, todayEt, {
          status: "skipped",
          now,
        });
        return { scheduleId, localDate: todayEt, status: "skipped", notified: false };
      }

      if (wonBefore) {
        // Day already won: strictly 0 LLM, emit generic evening_win push.
        const pushRes = await sendZeroPhiNotification(
          db,
          "evening_win",
          "/",
          options.notifierOptions
        );
        const notified = wasNotified(pushRes);
        finalizeScheduleSlot(db, scheduleId, todayEt, {
          status: "completed",
          notifiedAt: notified ? now : null,
          now,
        });
        return { scheduleId, localDate: todayEt, status: "completed", notified };
      }

      const decision = buildRecommendationForState(db, state);
      const eveningSession = await findOrCreateSlotSession(db, {
        scheduledDate: todayEt,
        slot: "evening",
        skillUsed: decision.skill,
        bucket: decision.bucket,
        targetDurationSec: decision.maxDurationMin * 60,
        now,
      });
      const streakSaver = await findOrCreateSlotSession(db, {
        scheduledDate: todayEt,
        slot: "last_call",
        skillUsed: "streak-saver",
        bucket: "streak_saver",
        targetDurationSec: 600,
        difficultyTier: 1,
        now,
      });

      const eveningTargetWho =
        state.athleteProfileJson?.targetWeeklyIntensityMins ?? 150;
      const eveningCompactSummary = [
        `Date: ${todayEt}.`,
        `Evening rescue options: ${decision.skill} (up to ${decision.maxDurationMin} min) or a 10-minute streak-saver.`,
        `Week: WHO ${state.weeklyIntensityMins}/${eveningTargetWho} min, streak ${state.currentStreak}d.`,
        reauthNeeded ? "Garmin key needs refresh." : "",
      ]
        .filter(Boolean)
        .join(" ");

      saveCoachNote(
        db,
        await buildOptionalCoachNote("evening_retry", {
          todayEt,
          decision,
          sessionUrl: `/s/${eveningSession.id}`,
          streakSaverUrl: `/s/${streakSaver.id}`,
          reauthNeeded,
          compactSummary: eveningCompactSummary,
        }),
        now
      );

      const pushRes = await sendZeroPhiNotification(
        db,
        "evening_ready",
        `/s/${eveningSession.id}`,
        options.notifierOptions
      );
      const notified = wasNotified(pushRes);

      finalizeScheduleSlot(db, scheduleId, todayEt, {
        status: "completed",
        sessionId: eveningSession.id,
        secondarySessionId: streakSaver.id,
        notifiedAt: notified ? now : null,
        now,
      });
      return {
        scheduleId,
        localDate: todayEt,
        status: "completed",
        sessionId: eveningSession.id,
        secondarySessionId: streakSaver.id,
        notified,
      };
    }

    if (scheduleId === "last_call") {
      // Strictly 0 LLM and 0 Garmin sync.
      const state = ensureAppStateRow(db);
      const todayActiveMins = getActiveMinutesForDate(db, todayEt);
      const completedSession = hasCompletedSessionForDate(db, todayEt)
        ? { scheduledDate: todayEt, status: "completed" }
        : getLatestSessionForDate(db, todayEt);

      if (!shouldFireLastCall(todayActiveMins, completedSession, state, todayEt)) {
        finalizeScheduleSlot(db, scheduleId, todayEt, {
          status: "skipped",
          now,
        });
        return { scheduleId, localDate: todayEt, status: "skipped", notified: false };
      }

      const streakSaver = await findOrCreateSlotSession(db, {
        scheduledDate: todayEt,
        slot: "last_call",
        skillUsed: "streak-saver",
        bucket: "streak_saver",
        targetDurationSec: 600,
        difficultyTier: 1,
        now,
      });

      const pushRes = await sendZeroPhiNotification(
        db,
        "last_call",
        `/s/${streakSaver.id}`,
        options.notifierOptions
      );
      const notified = wasNotified(pushRes);

      finalizeScheduleSlot(db, scheduleId, todayEt, {
        status: "completed",
        sessionId: streakSaver.id,
        notifiedAt: notified ? now : null,
        now,
      });
      return {
        scheduleId,
        localDate: todayEt,
        status: "completed",
        sessionId: streakSaver.id,
        notified,
      };
    }

    if (scheduleId === "night_prep") {
      // Strictly 0 LLM and 0 Garmin sync.
      const state = ensureAppStateRow(db);
      const decision = buildRecommendationForState(db, state);
      saveCoachNote(
        db,
        formatCoachNote("night_prep", { todayEt, decision }),
        now
      );

      const pushRes = await sendZeroPhiNotification(
        db,
        "night_prep",
        "/",
        options.notifierOptions
      );
      const notified = wasNotified(pushRes);

      finalizeScheduleSlot(db, scheduleId, todayEt, {
        status: "completed",
        notifiedAt: notified ? now : null,
        now,
      });
      return { scheduleId, localDate: todayEt, status: "completed", notified };
    }

    if (scheduleId === "sunday_review") {
      let catalogNote = "YouTube catalog refresh skipped.";
      try {
        const refresh = await refreshYouTubeCatalog(db, options.youtubeOptions);
        catalogNote = formatYouTubeCatalogNote(refresh);
      } catch (err) {
        catalogNote = `YouTube catalog refresh skipped (${sanitizeErrorCode(err)}).`;
      }

      const state = ensureAppStateRow(db);
      const targetWho = state.athleteProfileJson?.targetWeeklyIntensityMins ?? 150;
      const targetStrength = state.athleteProfileJson?.targetWeeklyStrengthCount ?? 2;
      const whoRatio = targetWho > 0 ? state.weeklyIntensityMins / targetWho : 0;
      const whoGrade =
        whoRatio >= 1
          ? "A"
          : whoRatio >= 0.8
            ? "B"
            : whoRatio >= 0.5
              ? "C"
              : "Reset week";

      const activeObjectives = db
        .select()
        .from(objectives)
        .where(eq(objectives.status, "active"))
        .all();
      const krRows =
        activeObjectives.length > 0
          ? db
              .select()
              .from(keyResults)
              .where(
                inArray(
                  keyResults.objectiveId,
                  activeObjectives.map((o) => o.id)
                )
              )
              .all()
          : [];
      const krsByObj = new Map<string, typeof krRows>();
      for (const kr of krRows) {
        const list = krsByObj.get(kr.objectiveId) ?? [];
        list.push(kr);
        krsByObj.set(kr.objectiveId, list);
      }

      const okrSummary =
        activeObjectives.length > 0
          ? activeObjectives
              .map((obj) => {
                const pacing = computeOkrPacing(
                  obj,
                  krsByObj.get(obj.id) ?? [],
                  now
                );
                return `- ${obj.title}: ${pacing.status} (${pacing.percentComplete}% vs ${pacing.expectedPacePercent}% expected)`;
              })
              .join("\n")
          : "- No active 90-day objectives yet.";

      const sinceDate = addDaysToIsoDate(todayEt, -14);
      const recentBenchmarks = db
        .select()
        .from(benchmarks)
        .orderBy(desc(benchmarks.recordedAt))
        .limit(20)
        .all();
      const recentNotes = db
        .select({ trainerNote: activityLogs.trainerNote })
        .from(activityLogs)
        .where(gte(activityLogs.localDate, sinceDate))
        .all()
        .map((r) => r.trainerNote)
        .filter((n): n is string => Boolean(n));

      const overload = evaluateProgressiveOverload(
        recentBenchmarks,
        state.lastOvernightHrv,
        state.baselineHrv,
        recentNotes
      );

      const sundaySummaryLines = [
        `Sunday Weekly Review (${todayEt})`,
        `WHO Intensity: ${state.weeklyIntensityMins}/${targetWho} min (${whoGrade}) · Strength: ${state.weeklyStrengthCount}/${targetStrength} sessions · Streak: ${state.currentStreak}d`,
        `OKR Pacing:\n${okrSummary}`,
        `Progressive Overload: ${overload.recommendation} — ${overload.reason}`,
        catalogNote,
      ];
      const sundayCompactSummary = [
        `Week ending ${todayEt}.`,
        `WHO ${state.weeklyIntensityMins}/${targetWho} min (grade ${whoGrade}), strength ${state.weeklyStrengthCount}/${targetStrength}, streak ${state.currentStreak}d.`,
        `Overload: ${overload.recommendation}.`,
        `Active OKRs: ${activeObjectives.length}.`,
      ].join(" ");

      saveCoachNote(
        db,
        await buildOptionalCoachNote("sunday_review", {
          todayEt,
          summaryLines: sundaySummaryLines,
          compactSummary: sundayCompactSummary,
        }),
        now
      );

      const pushRes = await sendZeroPhiNotification(
        db,
        "sunday_review",
        "/",
        options.notifierOptions
      );
      const notified = wasNotified(pushRes);

      finalizeScheduleSlot(db, scheduleId, todayEt, {
        status: "completed",
        notifiedAt: notified ? now : null,
        now,
      });
      return { scheduleId, localDate: todayEt, status: "completed", notified };
    }

    // garmin_key_expiry (E-16): emit zero-PHI alert once per day when <= 14 days left.
    const expiresAt = getGarminKeyExpiresAt();
    if (!expiresAt) {
      finalizeScheduleSlot(db, scheduleId, todayEt, {
        status: "skipped",
        now,
      });
      return { scheduleId, localDate: todayEt, status: "skipped", notified: false };
    }

    const daysRemaining = daysBetweenIsoDates(todayEt, expiresAt);
    if (daysRemaining > KEY_EXPIRY_WARNING_DAYS) {
      finalizeScheduleSlot(db, scheduleId, todayEt, {
        status: "skipped",
        now,
      });
      return { scheduleId, localDate: todayEt, status: "skipped", notified: false };
    }

    const prevAlertedDate = ensureAppStateRow(db).garminKeyExpiryAlertedDate;
    const marked = db
      .update(appState)
      .set({ garminKeyExpiryAlertedDate: todayEt })
      .where(
        and(
          eq(appState.id, 1),
          or(
            isNull(appState.garminKeyExpiryAlertedDate),
            ne(appState.garminKeyExpiryAlertedDate, todayEt)
          )
        )
      )
      .returning({ id: appState.id })
      .all();

    if (marked.length === 0) {
      finalizeScheduleSlot(db, scheduleId, todayEt, {
        status: "skipped",
        now,
      });
      return { scheduleId, localDate: todayEt, status: "skipped", notified: false };
    }

    const pushRes = await sendZeroPhiNotification(
      db,
      "garmin_key_expiry",
      "/",
      options.notifierOptions
    );
    if (pushRes.skipped) {
      // Do not consume today's alert date when delivery was disabled/unconfigured.
      db.update(appState)
        .set({ garminKeyExpiryAlertedDate: prevAlertedDate })
        .where(
          and(
            eq(appState.id, 1),
            eq(appState.garminKeyExpiryAlertedDate, todayEt)
          )
        )
        .run();
      finalizeScheduleSlot(db, scheduleId, todayEt, {
        status: "skipped",
        notifiedAt: null,
        now,
      });
      return { scheduleId, localDate: todayEt, status: "skipped", notified: false };
    }

    const notified = wasNotified(pushRes);

    finalizeScheduleSlot(db, scheduleId, todayEt, {
      status: "completed",
      notifiedAt: notified ? now : null,
      now,
    });
    return { scheduleId, localDate: todayEt, status: "completed", notified };
  } catch (err) {
    const errorCode = sanitizeErrorCode(err);
    if (claimed) {
      try {
        finalizeScheduleSlot(db, scheduleId, todayEt, {
          status: "failed",
          errorCode,
          now,
        });
      } catch {
        // Ignore secondary DB failure when reporting error.
      }
    }
    try {
      await sendZeroPhiNotification(
        db,
        "system_error",
        "/",
        options.notifierOptions
      );
    } catch {
      // Ignore secondary notifier failure.
    }
    console.error(`[pathfit-tick] slot ${scheduleId} failed (${errorCode})`);
    return {
      scheduleId,
      localDate: todayEt,
      status: "failed",
      errorCode,
      notified: false,
    };
  }
}

/**
 * Evaluates due DST-aware schedules (or a single explicit `--slot`) and executes
 * each idempotently via SQLite `schedule_runs` composite PK `(schedule_id, local_date)`.
 */
export async function runPathfitTick(
  db: PathFitDb,
  options: RunPathfitTickOptions = {}
): Promise<TickRunResult> {
  const now = options.now ?? new Date();
  const timeZone = options.timeZone ?? getTimezone();
  const clock = getLocalClockParts(now, timeZone);
  const dueSlots = options.slot
    ? [options.slot]
    : getDueSchedulesForClock(clock);

  const results: SlotRunOutcome[] = [];
  for (const scheduleId of dueSlots) {
    const outcome = await runSingleSlot(db, scheduleId, clock.localDate, now, options);
    results.push(outcome);
  }

  return {
    now: now.toISOString(),
    timeZone,
    localDate: clock.localDate,
    minutesOfDay: clock.minutesOfDay,
    dryRun: Boolean(options.dryRun),
    dueSlots,
    results,
  };
}

function parseCliArgs(argv: string[]): {
  slot?: ScheduleId;
  now?: Date;
  dryRun: boolean;
} {
  let slot: ScheduleId | undefined;
  let now: Date | undefined;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--slot") {
      const value = argv[i + 1];
      if (!value || !(SCHEDULE_IDS as readonly string[]).includes(value)) {
        throw new RangeError("InvalidSlot");
      }
      slot = value as ScheduleId;
      i += 1;
      continue;
    }
    if (arg === "--now") {
      const value = argv[i + 1];
      if (!value || !Number.isFinite(Date.parse(value))) {
        throw new RangeError("InvalidNowTimestamp");
      }
      now = new Date(value);
      i += 1;
      continue;
    }
    throw new RangeError("UnknownArgument");
  }

  return { slot, now, dryRun };
}

async function main(): Promise<void> {
  let db: PathFitDb | null = null;
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    db = getDb();
    const result = await runPathfitTick(db, {
      slot: cli.slot,
      now: cli.now,
      dryRun: cli.dryRun,
    });
    const summary = result.results.map((r) => ({
      scheduleId: r.scheduleId,
      localDate: r.localDate,
      status: r.status,
      ...(r.errorCode ? { errorCode: r.errorCode } : {}),
    }));
    process.stdout.write(
      `${JSON.stringify({
        localDate: result.localDate,
        dryRun: result.dryRun,
        dueSlots: result.dueSlots,
        results: summary,
      })}\n`
    );
    if (result.results.some((r) => r.status === "failed")) {
      process.exitCode = 1;
    }
  } catch (err) {
    const code = sanitizeErrorCode(err);
    if (db) {
      await sendZeroPhiNotification(db, "system_error", "/").catch(
        () => undefined
      );
    }
    console.error(`[pathfit-tick] fatal (${code})`);
    process.exitCode = 1;
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  void main();
}
