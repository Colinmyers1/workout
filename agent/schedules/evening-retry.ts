import { defineSchedule } from "eve/schedules";
import telegram from "../channels/telegram";

export default defineSchedule({
  cron: "45 17 * * *",
  timezone: "America/New_York",
  async run({ to, waitUntil, appAuth }) {
    const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
    if (!chatId) {
      console.warn(
        "[evening-retry] TELEGRAM_CHAT_ID is unset; skipping Telegram dispatch."
      );
      return;
    }

    const [{ desc, eq }, { ensureAppStateRow, getDb }, schema, coachingRules, garminClient] =
      await Promise.all([
        import("drizzle-orm"),
        import("../../db"),
        import("../../db/schema"),
        import("../../lib/coaching-rules"),
        import("../../lib/garmin-client"),
      ]);

    const db = getDb();
    const now = new Date();
    const todayEt = coachingRules.getEasternDateString(now);
    const initialState = await ensureAppStateRow(db);

    let inlineSyncSummary = "Skipped inline sync (last Garmin sync < 30m ago).";
    let reauthAlertNote = "";

    // Hobby schedules can jitter up to 15m; sync inline if the 5:30 PM sweep hasn't landed yet.
    if (coachingRules.isGarminSyncStale(initialState.lastGarminSyncAt, now, 30)) {
      const syncResult = await garminClient.syncGarminDaily(db, { now });
      inlineSyncSummary = `Ran inline Garmin sync (status=${syncResult.status}, inserted=${syncResult.insertedCount}, merged=${syncResult.mergedCount}).`;
      if (syncResult.status === "needs_reauth" && syncResult.shouldAlert) {
        reauthAlertNote =
          " Include one calm line noting Garmin needs re-authentication via `scripts/garmin-auth-seed.py` (status shown in the Control Room at `/`).";
      }
    }

    const state = await ensureAppStateRow(db);
    const todayActiveMins = await garminClient.getActiveMinutesForDate(db, todayEt);
    const [todaySession] = await db
      .select({
        id: schema.workoutSessions.id,
        status: schema.workoutSessions.status,
        skillUsed: schema.workoutSessions.skillUsed,
      })
      .from(schema.workoutSessions)
      .where(eq(schema.workoutSessions.scheduledDate, todayEt))
      .orderBy(desc(schema.workoutSessions.createdAt))
      .limit(1);

    const wonDay =
      todayActiveMins >= 15 || todaySession?.status === "completed";
    const isRestDay = state.restDayDate === todayEt;

    waitUntil(
      to(telegram, { chatId }).send(
        [
          `Evening Check-In (5:45 PM ET, ${todayEt}): ${inlineSyncSummary}`,
          `Current state: todayActiveMins=${todayActiveMins}, todaySessionStatus=${todaySession?.status ?? "none"}, isRestDay=${isRestDay}, garminStatus=${state.garminStatus}, currentStreak=${state.currentStreak}.`,
          isRestDay && !wonDay
            ? "Today is marked as a rest day. Call `no_reply` with reason `planned_rest_day`."
            : wonDay
              ? "Call `benchmarks_db` (`action: \"get_context\"`) and send a calm, brief Stoic note acknowledging today's completed session / >=15m daytime win and closing the day cleanly (no hype). Ask \"Weights used, RPE 1-10, anything tight?\" only if not already logged."
              : "Call `benchmarks_db` (`action: \"get_context\"`). Load the best evening skill via `eve__skill` and call `create_session` for BOTH (1) a full evening session matching today's recommendation and (2) a 10-minute zero-equipment `streak-saver` rescue (`bucket: \"streak_saver\"`, `targetDurationMin: 10`). Send both playable `/s/<sessionId>` links concisely with zero guilt.",
          reauthAlertNote,
        ]
          .filter(Boolean)
          .join("\n"),
        { auth: appAuth }
      )
    );
  },
});
