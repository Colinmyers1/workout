import { defineTool } from "eve/tools";
import { z } from "zod";

export default defineTool({
  description:
    "Sync or inspect Garmin biometrics (overnight sleep hours, HRV, baseline HRV, weekly WHO intensity minutes, strength count, streak, recent activities, and 30-day baseline). Safe to call when Garmin is unconfigured — returns status without throwing.",
  inputSchema: z.object({
    mode: z
      .enum(["daily", "baseline", "status"])
      .default("daily")
      .describe(
        "daily: pull latest sleep/HRV/WHO/activities from Garmin sidecar; baseline: pull 30-day baseline snapshot; status: read current cached DB state without hitting Garmin."
      ),
    localDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("Optional Eastern Time date override (YYYY-MM-DD) for daily sync."),
  }),
  async execute({ mode, localDate }) {
    const [{ desc, gte }, { ensureAppStateRow, getDb }, schema, coachingRules, garminClient] =
      await Promise.all([
        import("drizzle-orm"),
        import("../../db"),
        import("../../db/schema"),
        import("../../lib/coaching-rules"),
        import("../../lib/garmin-client"),
      ]);

    const db = getDb();
    const now = new Date();
    const todayEt = localDate ?? coachingRules.getEasternDateString(now);

    let syncResult: unknown = null;
    if (mode === "daily") {
      syncResult = await garminClient.syncGarminDaily(db, { now, localDate });
    } else if (mode === "baseline") {
      syncResult = await garminClient.syncGarminBaseline(db, { now });
    }

    const state = await ensureAppStateRow(db);
    const todayActiveMins = await garminClient.getActiveMinutesForDate(db, todayEt);
    const sinceDate = coachingRules.addDaysToIsoDate(todayEt, -7);

    const [latestBaseline] = await db
      .select()
      .from(schema.baselineSnapshots)
      .orderBy(desc(schema.baselineSnapshots.capturedAt))
      .limit(1);

    const recentActivities = await db
      .select()
      .from(schema.activityLogs)
      .where(gte(schema.activityLogs.localDate, sinceDate))
      .orderBy(desc(schema.activityLogs.localDate))
      .limit(15);

    const hrvDropPct =
      state.lastOvernightHrv !== null &&
      state.baselineHrv !== null &&
      state.baselineHrv > 0
        ? Math.round(
            ((state.baselineHrv - state.lastOvernightHrv) / state.baselineHrv) * 100
          )
        : null;

    return {
      mode,
      todayEt,
      syncResult,
      garminStatus: state.garminStatus,
      garminSyncStale: coachingRules.isGarminSyncStale(state.lastGarminSyncAt, now),
      lastGarminSyncAt: state.lastGarminSyncAt
        ? state.lastGarminSyncAt.toISOString()
        : null,
      sleepHours: state.lastOvernightSleepHours,
      hrv: state.lastOvernightHrv,
      baselineHrv: state.baselineHrv,
      hrvDropPct,
      weeklyIntensityMins: state.weeklyIntensityMins,
      weeklyStrengthCount: state.weeklyStrengthCount,
      currentStreak: state.currentStreak,
      longestStreak: state.longestStreak,
      todayActiveMins,
      latestBaseline: latestBaseline ?? null,
      recentActivities: recentActivities.map((a) => ({
        id: a.id,
        localDate: a.localDate,
        startedAt: a.startedAt ? a.startedAt.toISOString() : null,
        source: a.source,
        category: a.category,
        durationMin: Math.round(a.durationSec / 60),
        durationSec: a.durationSec,
        rpe: a.rpe,
        avgHr: a.avgHr,
        calories: a.calories,
        trainerNote: a.trainerNote,
      })),
    };
  },
});
