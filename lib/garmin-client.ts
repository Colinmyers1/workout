import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { ensureAppStateRow, type PathFitDb } from "../db";
import {
  activityLogs,
  appState,
  baselineSnapshots,
  garminCredentials,
  workoutSessions,
} from "../db/schema";
import {
  addDaysToIsoDate,
  computeNextStreak,
  findOverlappingSessionLog,
  getEasternDateString,
  getEasternWeekStart,
} from "./coaching-rules";
import { decryptJson, encryptJson, type EncryptedPayload } from "./crypto";
import { getGarminServiceUrl, getInternalSecret } from "./env";

export interface GarminActivityInput {
  garminActivityId: string;
  localDate: string;
  startedAt?: string | null;
  category: "strength" | "cardio" | "mobility" | "other";
  durationSec: number;
  avgHr?: number | null;
  calories?: number | null;
  name?: string | null;
}

export interface GarminDailyPayload {
  localDate?: string;
  sleepHours?: number | null;
  hrv?: number | null;
  baselineHrv?: number | null;
  weeklyIntensityMins?: number | null;
  activities?: GarminActivityInput[];
  rotatedEncryptedTokens?: EncryptedPayload | null;
}

export interface GarminBaselinePayload {
  capturedAt?: string;
  weightLbs?: number | null;
  vo2Max?: number | null;
  restingHr?: number | null;
  avgWeeklyIntensityMins?: number | null;
  baselineHrv?: number | null;
  benchmarksJson?: Record<string, unknown> | null;
}

export interface GarminSyncResult {
  status: "connected" | "needs_reauth" | "unconfigured" | "error";
  shouldAlert?: boolean;
  syncedAt?: string;
  mergedCount: number;
  insertedCount: number;
  skippedDuplicateCount: number;
  weeklyIntensityMins: number;
  weeklyStrengthCount: number;
  currentStreak: number;
  error?: string;
}

const REAUTH_ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export async function recalculateWeeklyStrengthCount(
  db: PathFitDb,
  referenceDate: Date = new Date()
): Promise<number> {
  const weekStart = getEasternWeekStart(referenceDate);
  const weekEnd = addDaysToIsoDate(weekStart, 6);

  const rows = await db
    .select({ id: activityLogs.id })
    .from(activityLogs)
    .where(
      and(
        gte(activityLogs.localDate, weekStart),
        lte(activityLogs.localDate, weekEnd),
        eq(activityLogs.category, "strength")
      )
    );

  return rows.length;
}

export async function getActiveMinutesForDate(
  db: PathFitDb,
  localDate: string
): Promise<number> {
  const rows = await db
    .select({ durationSec: activityLogs.durationSec })
    .from(activityLogs)
    .where(eq(activityLogs.localDate, localDate));

  const totalSec = rows.reduce((sum, row) => sum + row.durationSec, 0);
  return Math.round(totalSec / 60);
}

export async function ingestGarminPayload(
  db: PathFitDb,
  payload: GarminDailyPayload,
  options?: { now?: Date }
): Promise<GarminSyncResult> {
  const now = options?.now ?? new Date();
  const state = await ensureAppStateRow(db);
  const todayEt = payload.localDate ?? getEasternDateString(now);
  const activities = payload.activities ?? [];

  const targetDates = Array.from(
    new Set(activities.map((a) => a.localDate).filter(Boolean))
  );

  const existingLogs =
    targetDates.length > 0
      ? await db
          .select()
          .from(activityLogs)
          .where(inArray(activityLogs.localDate, targetDates))
      : [];

  const existingByGarminId = new Map<string, typeof activityLogs.$inferSelect>();
  if (activities.length > 0) {
    const garminIds = activities.map((a) => a.garminActivityId).filter(Boolean);
    if (garminIds.length > 0) {
      const matched = await db
        .select()
        .from(activityLogs)
        .where(inArray(activityLogs.garminActivityId, garminIds));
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

  for (const act of activities) {
    if (!act.garminActivityId) {
      continue;
    }

    if (existingByGarminId.has(act.garminActivityId)) {
      skippedDuplicateCount += 1;
      continue;
    }

    const overlap = findOverlappingSessionLog(
      act.startedAt ?? null,
      act.localDate,
      existingLogs,
      45
    );

    if (overlap) {
      const nextDuration = Math.max(overlap.durationSec, act.durationSec);
      await db
        .update(activityLogs)
        .set({
          garminActivityId: act.garminActivityId,
          avgHr: act.avgHr ?? overlap.avgHr,
          calories: act.calories ?? overlap.calories,
          durationSec: nextDuration,
        })
        .where(eq(activityLogs.id, overlap.id));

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
      startedAt: act.startedAt ? new Date(act.startedAt) : null,
      source: "garmin",
      category: act.category,
      durationSec: act.durationSec,
      garminActivityId: act.garminActivityId,
      avgHr: act.avgHr ?? null,
      calories: act.calories ?? null,
      trainerNote: act.name ?? null,
    };

    const inserted = await db
      .insert(activityLogs)
      .values(newRow)
      .onConflictDoNothing({ target: activityLogs.garminActivityId })
      .returning();

    if (inserted[0]) {
      existingLogs.push(inserted[0]);
      existingByGarminId.set(act.garminActivityId, inserted[0]);
      insertedCount += 1;
    } else {
      skippedDuplicateCount += 1;
    }
  }

  if (payload.rotatedEncryptedTokens) {
    await db
      .update(garminCredentials)
      .set({
        encryptedTokens: payload.rotatedEncryptedTokens.ciphertext,
        iv: payload.rotatedEncryptedTokens.iv,
        authTag: payload.rotatedEncryptedTokens.authTag,
        updatedAt: now,
      })
      .where(eq(garminCredentials.id, 1));
  }

  const weeklyStrengthCount = await recalculateWeeklyStrengthCount(db, now);
  const weeklyIntensityMins =
    payload.weeklyIntensityMins ?? state.weeklyIntensityMins;

  const todayActiveMins = await getActiveMinutesForDate(db, todayEt);
  const completedSessions = await db
    .select({ id: workoutSessions.id })
    .from(workoutSessions)
    .where(
      and(
        eq(workoutSessions.scheduledDate, todayEt),
        eq(workoutSessions.status, "completed")
      )
    )
    .limit(1);

  const qualified = todayActiveMins >= 15 || completedSessions.length > 0;
  const streak = computeNextStreak(state, todayEt, qualified);

  await db
    .update(appState)
    .set({
      weeklyIntensityMins,
      weeklyStrengthCount,
      lastOvernightSleepHours:
        payload.sleepHours !== undefined
          ? payload.sleepHours
          : state.lastOvernightSleepHours,
      lastOvernightHrv:
        payload.hrv !== undefined ? payload.hrv : state.lastOvernightHrv,
      baselineHrv:
        payload.baselineHrv !== undefined
          ? payload.baselineHrv
          : state.baselineHrv,
      lastGarminSyncAt: now,
      garminStatus: "connected",
      garminNeedsReauthAlertedAt: null,
      currentStreak: streak.currentStreak,
      longestStreak: streak.longestStreak,
      streakFreezes: streak.streakFreezes,
      lastActiveDate: streak.lastActiveDate,
    })
    .where(eq(appState.id, 1));

  return {
    status: "connected",
    syncedAt: now.toISOString(),
    mergedCount,
    insertedCount,
    skippedDuplicateCount,
    weeklyIntensityMins,
    weeklyStrengthCount,
    currentStreak: streak.currentStreak,
  };
}

export async function markGarminNeedsReauth(
  db: PathFitDb,
  now: Date = new Date()
): Promise<{ shouldAlert: boolean }> {
  const state = await ensureAppStateRow(db);
  const lastAlertMs = state.garminNeedsReauthAlertedAt?.getTime() ?? 0;
  const shouldAlert = now.getTime() - lastAlertMs > REAUTH_ALERT_COOLDOWN_MS;

  await db
    .update(appState)
    .set({
      garminStatus: "needs_reauth",
      ...(shouldAlert ? { garminNeedsReauthAlertedAt: now } : {}),
    })
    .where(eq(appState.id, 1));

  return { shouldAlert };
}

export async function storeEncryptedGarminTokens(
  db: PathFitDb,
  rawTokenDump: unknown,
  email?: string | null
): Promise<{ updatedAt: string }> {
  await ensureAppStateRow(db);
  const encrypted = encryptJson(rawTokenDump);
  const now = new Date();

  await db
    .insert(garminCredentials)
    .values({
      id: 1,
      encryptedTokens: encrypted.ciphertext,
      iv: encrypted.iv,
      authTag: encrypted.authTag,
      garminEmail: email ?? null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: garminCredentials.id,
      set: {
        encryptedTokens: encrypted.ciphertext,
        iv: encrypted.iv,
        authTag: encrypted.authTag,
        garminEmail: email ?? null,
        updatedAt: now,
      },
    });

  await db
    .update(appState)
    .set({
      garminStatus: "connected",
      garminNeedsReauthAlertedAt: null,
    })
    .where(eq(appState.id, 1));

  return { updatedAt: now.toISOString() };
}

export async function loadDecryptedGarminTokens<T = Record<string, unknown>>(
  db: PathFitDb
): Promise<{ tokens: T; garminEmail: string | null } | null> {
  const [row] = await db
    .select()
    .from(garminCredentials)
    .where(eq(garminCredentials.id, 1))
    .limit(1);

  if (!row) {
    return null;
  }

  const tokens = decryptJson<T>({
    ciphertext: row.encryptedTokens,
    iv: row.iv,
    authTag: row.authTag,
  });

  return { tokens, garminEmail: row.garminEmail };
}

function buildInternalHeaders(): HeadersInit {
  const secret = getInternalSecret();
  return {
    "content-type": "application/json",
    ...(secret ? { "x-pathfit-internal-secret": secret } : {}),
  };
}

export async function syncGarminDaily(
  db: PathFitDb,
  options?: { now?: Date; localDate?: string }
): Promise<GarminSyncResult> {
  const now = options?.now ?? new Date();
  const state = await ensureAppStateRow(db);
  const baseUrl = getGarminServiceUrl();

  const [cred] = await db
    .select()
    .from(garminCredentials)
    .where(eq(garminCredentials.id, 1))
    .limit(1);

  if (!baseUrl || !cred) {
    if (state.garminStatus !== "needs_reauth") {
      await db
        .update(appState)
        .set({ garminStatus: "unconfigured" })
        .where(eq(appState.id, 1));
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

  const localDate = options?.localDate ?? getEasternDateString(now);

  try {
    const response = await fetch(new URL("/garmin/sync/daily", baseUrl), {
      method: "POST",
      headers: buildInternalHeaders(),
      body: JSON.stringify({
        encryptedTokens: cred.encryptedTokens,
        iv: cred.iv,
        authTag: cred.authTag,
        garminEmail: cred.garminEmail,
        localDate,
      }),
    });

    if (response.status === 401 || response.status === 403) {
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
        error: `Garmin sidecar returned HTTP ${response.status}`,
      };
    }

    if (!response.ok) {
      return {
        status: "error",
        mergedCount: 0,
        insertedCount: 0,
        skippedDuplicateCount: 0,
        weeklyIntensityMins: state.weeklyIntensityMins,
        weeklyStrengthCount: state.weeklyStrengthCount,
        currentStreak: state.currentStreak,
        error: `Garmin sidecar returned HTTP ${response.status}`,
      };
    }

    const payload = (await response.json()) as GarminDailyPayload;
    return await ingestGarminPayload(db, payload, { now });
  } catch (err) {
    return {
      status: "error",
      mergedCount: 0,
      insertedCount: 0,
      skippedDuplicateCount: 0,
      weeklyIntensityMins: state.weeklyIntensityMins,
      weeklyStrengthCount: state.weeklyStrengthCount,
      currentStreak: state.currentStreak,
      error: err instanceof Error ? err.message : "Garmin sync failed",
    };
  }
}

export async function syncGarminBaseline(
  db: PathFitDb,
  options?: { now?: Date }
): Promise<{
  status: "connected" | "needs_reauth" | "unconfigured" | "error";
  shouldAlert?: boolean;
  snapshotId?: string;
  error?: string;
}> {
  const now = options?.now ?? new Date();
  const baseUrl = getGarminServiceUrl();

  const [cred] = await db
    .select()
    .from(garminCredentials)
    .where(eq(garminCredentials.id, 1))
    .limit(1);

  if (!baseUrl || !cred) {
    return { status: "unconfigured" };
  }

  try {
    const response = await fetch(new URL("/garmin/sync/baseline", baseUrl), {
      method: "POST",
      headers: buildInternalHeaders(),
      body: JSON.stringify({
        encryptedTokens: cred.encryptedTokens,
        iv: cred.iv,
        authTag: cred.authTag,
        garminEmail: cred.garminEmail,
      }),
    });

    if (response.status === 401 || response.status === 403) {
      const { shouldAlert } = await markGarminNeedsReauth(db, now);
      return {
        status: "needs_reauth",
        shouldAlert,
        error: `Garmin sidecar returned HTTP ${response.status}`,
      };
    }

    if (!response.ok) {
      return {
        status: "error",
        error: `Garmin sidecar returned HTTP ${response.status}`,
      };
    }

    const payload = (await response.json()) as GarminBaselinePayload;
    const snapshotId = `base-${randomUUID()}`;
    const capturedAt = payload.capturedAt ?? getEasternDateString(now);

    await db.insert(baselineSnapshots).values({
      id: snapshotId,
      capturedAt,
      weightLbs: payload.weightLbs ?? null,
      vo2Max: payload.vo2Max ?? null,
      restingHr: payload.restingHr ?? null,
      avgWeeklyIntensityMins: payload.avgWeeklyIntensityMins ?? null,
      benchmarksJson: payload.benchmarksJson ?? null,
    });

    await db
      .update(appState)
      .set({
        ...(payload.baselineHrv !== undefined && payload.baselineHrv !== null
          ? { baselineHrv: payload.baselineHrv }
          : {}),
        garminStatus: "connected",
        garminNeedsReauthAlertedAt: null,
        lastGarminSyncAt: now,
      })
      .where(eq(appState.id, 1));

    return { status: "connected", snapshotId };
  } catch (err) {
    return {
      status: "error",
      error: err instanceof Error ? err.message : "Garmin baseline sync failed",
    };
  }
}
