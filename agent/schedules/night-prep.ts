import { defineSchedule } from "eve/schedules";
import telegram from "../channels/telegram";

export default defineSchedule({
  cron: "30 21 * * *",
  timezone: "America/New_York",
  async run({ to, waitUntil, appAuth }) {
    const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
    if (!chatId) {
      console.warn(
        "[night-prep] TELEGRAM_CHAT_ID is unset; skipping Telegram dispatch."
      );
      return;
    }

    waitUntil(
      to(telegram, { chatId }).send(
        "Night Prep (9:30 PM ET): Call `benchmarks_db` with `action: \"get_context\"` to inspect tomorrow's likely focus (accounting for the 2-week ramp if active, equipment, and recent recovery notes). Send a single calm Stoic line telling the athlete what gear/space to stage tonight for tomorrow morning. Plain text, no hype.",
        { auth: appAuth }
      )
    );
  },
});
