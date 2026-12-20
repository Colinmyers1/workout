import { defineSchedule } from "eve/schedules";
import telegram from "../channels/telegram";

export default defineSchedule({
  cron: "5 7 * * *",
  timezone: "America/New_York",
  async run({ to, waitUntil, appAuth }) {
    const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
    if (!chatId) {
      console.warn(
        "[five-min-nudge] TELEGRAM_CHAT_ID is unset; skipping Telegram dispatch."
      );
      return;
    }

    const [{ desc, eq }, { ensureAppStateRow, getDb }, schema, coachingRules] =
      await Promise.all([
        import("drizzle-orm"),
        import("../../db"),
        import("../../db/schema"),
        import("../../lib/coaching-rules"),
      ]);

    const db = getDb();
    const todayEt = coachingRules.getEasternDateString(new Date());
    const state = await ensureAppStateRow(db);

    const [todaySession] = await db
      .select({
        scheduledDate: schema.workoutSessions.scheduledDate,
        status: schema.workoutSessions.status,
      })
      .from(schema.workoutSessions)
      .where(eq(schema.workoutSessions.scheduledDate, todayEt))
      .orderBy(desc(schema.workoutSessions.createdAt))
      .limit(1);

    if (!coachingRules.shouldFireFiveMinNudge(todaySession ?? null, state, todayEt)) {
      return;
    }

    waitUntil(
      to(telegram, { chatId }).send(
        "Five-Minute Nudge (7:05 AM ET): Today's morning session is still pending and not deferred or marked rest. Call `benchmarks_db` (`action: \"get_context\"`) to grab today's session link if present, then send a calm 1–2 sentence Stoic nudge offering to start now or reply \"tonight\" to defer. Zero guilt.",
        { auth: appAuth }
      )
    );
  },
});
