import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { ensureAppStateRow, type PathFitDb } from "../db";
import {
  activityLogs,
  appState,
  baselineSnapshots,
  workoutSessions,
} from "../db/schema";
import {
  getActiveMinutesForDate,
  recalculateWeeklyStrengthCount,
} from "./activity-stats";
import {
  computeNextStreak,
  findOverlappingSessionLog,
  getEasternDateString,
  isValidIsoCalendarDate,
} from "./coaching-rules";
import {
  fetchGarminBaselineFromPersonalApi,
  fetchGarminDailyFromPersonalApi,
  MAX_GARMIN_ACTIVITIES,
  type GarminActivityInput,
  type GarminBaselinePayload,
  type GarminDailyPayload,
  type GarminPersonalApiOptions,
} from "./garmin-personal-api";

export { getActiveMinutesForDate, recalculateWeeklyStrengthCount };
export type { GarminActivityInput, GarminBaselinePayload, GarminDailyPayload };

export const REAUTH_ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SYNC_COOLDOWN_MS = 5 * 60 * 1000; // 5 min cooldown (A-10)

export interface GarminSyncResult {
  status: "connected" | "needs_reauth" | "unconfigured" | "cooldown" | "error";
  shouldAlert?: boolean;
  retryAfterSec?: number;
  syncedAt?: string;
  mergedCount: number;
  insertedCount: number;
  skippedDuplicateCount: number;
  weeklyIntensityMins: number;
  weeklyStrengthCount: number;
  currentStreak: number;
  error?: string;
}

export async function ingestGarminPayload(
  db: PathFitDb,
  payload: GarminDailyPayload,
  options?: { now?: Date }
): Promise<GarminSyncResult> {
  const now = options?.now ?? new Date();
  const todayEt = payload.localDate ?? getEasternDateString(now);
  if (!isValidIsoCalendarDate(todayEt)) {
    throw new Error("Invalid localDate (expected valid YYYY-MM-DD)");
  }

  const rawActivities = payload.activities ?? [];
  if (rawActivities.length > MAX_GARMIN_ACTIVITIES) {
    throw new Error(
      `Garmin payload exceeds maximum of ${MAX_GARMIN_ACTIVITIES} activities`
    );
  }
  for (const act of rawActivities) {
    if (!isValidIsoCalendarDate(act.localDate)) {
      throw new Error("Invalid activity localDate (expected valid YYYY-MM-DD)");
    }
  }

  const safeBaselineHrv =
    payload.baselineHrv !== undefined &&
    payload.baselineHrv !== null &&
    Number.isFinite(payload.baselineHrv) &&
    payload.baselineHrv >= 15 &&
    payload.baselineHrv <= 200
      ? payload.baselineHrv
      : undefined;

  const safeSleepHours =
    payload.sleepHours !== undefined &&
    payload.sleepHours !== null &&
    Number.isFinite(payload.sleepHours) &&
    payload.sleepHours >= 0 &&
    payload.sleepHours <= 24
      ? payload.sleepHours
      : payload.sleepHours === null
        ? null
        : undefined;

  const safeHrv =
    payload.hrv !== undefined &&
    payload.hrv !== null &&
    Number.isFinite(payload.hrv) &&
    payload.hrv >= 0 &&
    payload.hrv <= 400
      ? payload.hrv
      : payload.hrv === null
        ? null
        : undefined;

  return db.transaction((tx) => {
    const dbTx = tx as unknown as PathFitDb;
    const state = ensureAppStateRow(dbTx);

    const targetDates = Array.from(
      new Set(rawActivities.map((a) => a.localDate).filter(Boolean))
    );

    const existingLogs =
      targetDates.length > 0
        ? tx
            .select()
            .from(activityLogs)
            .where(inArray(activityLogs.localDate, targetDates))
            .all()
        : [];

    const existingByGarminId = new Map<
      string,
      typeof activityLogs.$inferSelect
    >();
    if (rawActivities.length > 0) {
      const garminIds = rawActivities
        .map((a) => a.garminActivityId)
        .filter(Boolean);
      if (garminIds.length > 0) {
        const matched = tx
          .select()
          .from(activityLogs)
          .where(inArray(activityLogs.garminActivityId, garminIds))
          .all();
        for (const row of matched) {
          if (row.garminActivityId) {
            existingByGarminId.set(row.garminActivityId, row);
          }
        }
      }
    }

    let mergedCount = 0;
    let insertedCount = 0;
    let skippedDuplicateCount = 0;

    for (const act of rawActivities) {
      if (!act.garminActivityId) {
        continue;
      }

      // Untrusted activity names are NEVER persisted into trainerNote.
      if (existingByGarminId.has(act.garminActivityId)) {
        skippedDuplicateCount += 1;
        continue;
      }

      const startedAtDate =
        act.startedAt && Number.isFinite(Date.parse(act.startedAt))
          ? new Date(act.startedAt)
          : null;

      const overlap = findOverlappingSessionLog(
        startedAtDate,
        act.localDate,
        existingLogs,
        45
      );

      if (overlap) {
        const nextDuration = Math.max(overlap.durationSec, act.durationSec);
        tx.update(activityLogs)
          .set({
            garminActivityId: act.garminActivityId,
            avgHr: act.avgHr ?? overlap.avgHr,
            calories: act.calories ?? overlap.calories,
            durationSec: nextDuration,
          })
          .where(eq(activityLogs.id, overlap.id))
          .run();

        overlap.garminActivityId = act.garminActivityId;
        overlap.avgHr = act.avgHr ?? overlap.avgHr;
        overlap.calories = act.calories ?? overlap.calories;
        overlap.durationSec = nextDuration;
        existingByGarminId.set(act.garminActivityId, overlap);
        mergedCount += 1;
        continue;
      }

      const newRow: typeof activityLogs.$inferInsert = {
        id: `log-garmin-${act.garminActivityId}`,
        localDate: act.localDate,
        startedAt: startedAtDate,
        source: "garmin",
        category: act.category,
        durationSec: Math.max(0, Math.min(86400, Math.round(act.durationSec))),
        garminActivityId: act.garminActivityId,
        avgHr: act.avgHr ?? null,
        calories: act.calories ?? null,
        // CRITICAL (A-2): Never copy untrusted Garmin act.name into activity_logs.trainer_note!
        trainerNote: null,
      };

      const inserted = tx
        .insert(activityLogs)
        .values(newRow)
        .onConflictDoNothing({ target: activityLogs.garminActivityId })
        .returning()
        .all();

      if (inserted[0]) {
        existingLogs.push(inserted[0]);
        existingByGarminId.set(act.garminActivityId, inserted[0]);
        insertedCount += 1;
      } else {
        skippedDuplicateCount += 1;
      }
    }

    const weeklyStrengthCount = recalculateWeeklyStrengthCount(dbTx, now);
    const weeklyIntensityMins =
      payload.weeklyIntensityMins !== undefined &&
      payload.weeklyIntensityMins !== null &&
      Number.isFinite(payload.weeklyIntensityMins)
        ? Math.max(0, Math.min(10080, Math.round(payload.weeklyIntensityMins)))
        : state.weeklyIntensityMins;

    const todayActiveMins = getActiveMinutesForDate(dbTx, todayEt);
    const completedSession = tx
      .select({ id: workoutSessions.id })
      .from(workoutSessions)
      .where(
        and(
          eq(workoutSessions.scheduledDate, todayEt),
          eq(workoutSessions.status, "completed")
        )
      )
      .get();

    const qualified = todayActiveMins >= 15 || Boolean(completedSession);
    const streak = computeNextStreak(state, todayEt, qualified);

    tx.update(appState)
      .set({
        weeklyIntensityMins,
        weeklyStrengthCount,
        ...(safeSleepHours !== undefined
          ? { lastOvernightSleepHours: safeSleepHours }
          : {}),
        ...(safeHrv !== undefined ? { lastOvernightHrv: safeHrv } : {}),
        ...(safeBaselineHrv !== undefined
          ? { baselineHrv: safeBaselineHrv }
          : {}),
        lastGarminSyncAt: now,
        garminStatus: "connected",
        garminNeedsReauthAlertedAt: null,
        currentStreak: streak.currentStreak,
        longestStreak: streak.longestStreak,
        streakFreezes: streak.streakFreezes,
        lastActiveDate: streak.lastActiveDate,
      })
      .where(eq(appState.id, 1))
      .run();

    return {
      status: "connected" as const,
      syncedAt: now.toISOString(),
      mergedCount,
      insertedCount,
      skippedDuplicateCount,
      weeklyIntensityMins,
      weeklyStrengthCount,
      currentStreak: streak.currentStreak,
    };
  });
}

/**
 * Atomically marks Garmin status as `needs_reauth` and emits `shouldAlert: true`
 * at most once per 24-hour cooldown window (A-4).
 */
export async function markGarminNeedsReauth(
  db: PathFitDb,
  now: Date = new Date()
): Promise<{ shouldAlert: boolean }> {
  const cutoff = new Date(now.getTime() - REAUTH_ALERT_COOLDOWN_MS);

  return db.transaction((tx) => {
    ensureAppStateRow(tx as unknown as PathFitDb);

    const alertedRows = tx
      .update(appState)
      .set({
        garminStatus: "needs_reauth",
        garminNeedsReauthAlertedAt: now,
      })
      .where(
        and(
          eq(appState.id, 1),
          or(
            isNull(appState.garminNeedsReauthAlertedAt),
            lt(appState.garminNeedsReauthAlertedAt, cutoff)
          )
        )
      )
      .returning({ id: appState.id })
      .all();

    if (alertedRows.length > 0) {
      return { shouldAlert: true };
    }

    // Cooldown still active: ensure status is needs_reauth without bumping alert timestamp.
    tx.update(appState)
      .set({ garminStatus: "needs_reauth" })
      .where(eq(appState.id, 1))
      .run();

    return { shouldAlert: false };
  });
}

export interface SyncGarminOptions extends GarminPersonalApiOptions {
  cooldownMs?: number;
  bypassCooldown?: boolean;
}

export async function syncGarminDaily(
  db: PathFitDb,
  options?: SyncGarminOptions
): Promise<GarminSyncResult> {
  const now = options?.now ?? new Date();
  const state = ensureAppStateRow(db);
  const cooldownMs = options?.cooldownMs ?? DEFAULT_SYNC_COOLDOWN_MS;

  if (!options?.bypassCooldown && state.lastGarminSyncAt && cooldownMs > 0) {
    const elapsedMs = now.getTime() - state.lastGarminSyncAt.getTime();
    if (elapsedMs >= 0 && elapsedMs < cooldownMs) {
      return {
        status: "cooldown",
        retryAfterSec: Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 1000)),
        mergedCount: 0,
        insertedCount: 0,
        skippedDuplicateCount: 0,
        weeklyIntensityMins: state.weeklyIntensityMins,
        weeklyStrengthCount: state.weeklyStrengthCount,
        currentStreak: state.currentStreak,
      };
    }
  }

  const fetched = await fetchGarminDailyFromPersonalApi({
    ...options,
    now,
  });

  if (!fetched.ok) {
    if (fetched.status === "unconfigured") {
      if (state.garminStatus !== "needs_reauth") {
        db.update(appState)
          .set({ garminStatus: "unconfigured" })
          .where(eq(appState.id, 1))
          .run();
      }
      return {
        status: "unconfigured",
        mergedCount: 0,
        insertedCount: 0,
        skippedDuplicateCount: 0,
        weeklyIntensityMins: state.weeklyIntensityMins,
        weeklyStrengthCount: state.weeklyStrengthCount,
        currentStreak: state.currentStreak,
      };
    }

    if (fetched.status === "needs_reauth") {
      const { shouldAlert } = await markGarminNeedsReauth(db, now);
      return {
        status: "needs_reauth",
        shouldAlert,
        mergedCount: 0,
        insertedCount: 0,
        skippedDuplicateCount: 0,
        weeklyIntensityMins: state.weeklyIntensityMins,
        weeklyStrengthCount: state.weeklyStrengthCount,
        currentStreak: state.currentStreak,
        error: fetched.errorCode,
      };
    }

    return {
      status: "error",
      mergedCount: 0,
      insertedCount: 0,
      skippedDuplicateCount: 0,
      weeklyIntensityMins: state.weeklyIntensityMins,
      weeklyStrengthCount: state.weeklyStrengthCount,
      currentStreak: state.currentStreak,
      error: fetched.errorCode,
    };
  }

  return ingestGarminPayload(db, fetched.data, { now });
}

export async function syncGarminBaseline(
  db: PathFitDb,
  options?: SyncGarminOptions
): Promise<{
  status: "connected" | "needs_reauth" | "unconfigured" | "cooldown" | "error";
  shouldAlert?: boolean;
  retryAfterSec?: number;
  snapshotId?: string;
  warnings?: string[];
  error?: string;
}> {
  const now = options?.now ?? new Date();
  const state = ensureAppStateRow(db);
  const cooldownMs = options?.cooldownMs ?? DEFAULT_SYNC_COOLDOWN_MS;

  if (!options?.bypassCooldown && state.lastGarminSyncAt && cooldownMs > 0) {
    const elapsedMs = now.getTime() - state.lastGarminSyncAt.getTime();
    if (elapsedMs >= 0 && elapsedMs < cooldownMs) {
      return {
        status: "cooldown",
        retryAfterSec: Math.max(1, Math.ceil((cooldownMs - elapsedMs) / 1000)),
      };
    }
  }

  const fetched = await fetchGarminBaselineFromPersonalApi({
    ...options,
    now,
  });

  if (!fetched.ok) {
    if (fetched.status === "unconfigured") {
      return { status: "unconfigured" };
    }
    if (fetched.status === "needs_reauth") {
      const { shouldAlert } = await markGarminNeedsReauth(db, now);
      return { status: "needs_reauth", shouldAlert, error: fetched.errorCode };
    }
    return { status: "error", error: fetched.errorCode };
  }

  const payload = fetched.data;
  const capturedAt = payload.capturedAt ?? getEasternDateString(now);
  if (!isValidIsoCalendarDate(capturedAt)) {
    return { status: "error", error: "invalid_response" };
  }
  const snapshotId = `base-${randomUUID()}`;

  db.transaction((tx) => {
    ensureAppStateRow(tx as unknown as PathFitDb);

    tx.insert(baselineSnapshots)
      .values({
        id: snapshotId,
        capturedAt,
        weightLbs:
          payload.weightLbs !== undefined &&
          payload.weightLbs !== null &&
          payload.weightLbs >= 50 &&
          payload.weightLbs <= 500
            ? payload.weightLbs
            : null,
        vo2Max:
          payload.vo2Max !== undefined &&
          payload.vo2Max !== null &&
          payload.vo2Max >= 10 &&
          payload.vo2Max <= 100
            ? payload.vo2Max
            : null,
        restingHr:
          payload.restingHr !== undefined &&
          payload.restingHr !== null &&
          payload.restingHr >= 25 &&
          payload.restingHr <= 160
            ? Math.round(payload.restingHr)
            : null,
        avgWeeklyIntensityMins:
          payload.avgWeeklyIntensityMins !== undefined &&
          payload.avgWeeklyIntensityMins !== null &&
          payload.avgWeeklyIntensityMins >= 0 &&
          payload.avgWeeklyIntensityMins <= 10080
            ? Math.round(payload.avgWeeklyIntensityMins)
            : null,
        benchmarksJson: payload.benchmarksJson ?? null,
      })
      .run();

    tx.update(appState)
      .set({
        ...(payload.baselineHrv !== undefined &&
        payload.baselineHrv !== null &&
        payload.baselineHrv >= 15 &&
        payload.baselineHrv <= 200
          ? { baselineHrv: payload.baselineHrv }
          : {}),
        garminStatus: "connected",
        garminNeedsReauthAlertedAt: null,
        lastGarminSyncAt: now,
      })
      .where(eq(appState.id, 1))
      .run();
  });

  return {
    status: "connected",
    snapshotId,
    warnings: fetched.warnings,
  };
}
