import { defineSchedule } from "eve/schedules";
import telegram from "../channels/telegram";

export default defineSchedule({
  cron: "30 20 * * *",
  timezone: "America/New_York",
  async run({ to, waitUntil, appAuth }) {
    const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
    if (!chatId) {
      console.warn(
        "[last-call] TELEGRAM_CHAT_ID is unset; skipping Telegram dispatch."
      );
      return;
    }

    const [
      { desc, eq },
      { ensureAppStateRow, getDb },
      schema,
      coachingRules,
      garminClient,
    ] = await Promise.all([
      import("drizzle-orm"),
      import("../../db"),
      import("../../db/schema"),
      import("../../lib/coaching-rules"),
      import("../../lib/garmin-client"),
    ]);

    const db = getDb();
    const todayEt = coachingRules.getEasternDateString(new Date());
    const state = await ensureAppStateRow(db);
    const todayActiveMins = await garminClient.getActiveMinutesForDate(db, todayEt);

    const [todaySession] = await db
      .select({
        scheduledDate: schema.workoutSessions.scheduledDate,
        status: schema.workoutSessions.status,
      })
      .from(schema.workoutSessions)
      .where(eq(schema.workoutSessions.scheduledDate, todayEt))
      .orderBy(desc(schema.workoutSessions.createdAt))
      .limit(1);

    if (
      !coachingRules.shouldFireLastCall(
        todayActiveMins,
        todaySession ?? null,
        state,
        todayEt
      )
    ) {
      return;
    }

    waitUntil(
      to(telegram, { chatId }).send(
        "Last Call (8:30 PM ET): Under 15 active minutes logged today, no completed session, and not marked as a rest day. Call `benchmarks_db` (`action: \"get_context\"`), load `streak-saver` via `eve__skill`, call `create_session` with `skill: \"streak-saver\"`, `bucket: \"streak_saver\"`, `difficultyTier: 1`, `targetDurationMin: 10`, and send one calm Stoic 2-line reminder with the 10-minute Streak Saver link and the reminder that rest days can be declared anytime. Zero guilt.",
        { auth: appAuth }
      )
    );
  },
});
