import { defineSchedule } from "eve/schedules";
import telegram from "../channels/telegram";

export default defineSchedule({
  cron: "30 17 * * *",
  timezone: "America/New_York",
  async run({ to, waitUntil, appAuth }) {
    const [{ getDb }, { getAppBaseUrl }, { syncGarminDaily }] = await Promise.all([
      import("../../db"),
      import("../../lib/env"),
      import("../../lib/garmin-client"),
    ]);

    const result = await syncGarminDaily(getDb(), { now: new Date() });

    if (result.status !== "needs_reauth" || !result.shouldAlert) {
      return;
    }

    const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
    if (!chatId) {
      console.warn(
        "[daytime-garmin-sweep] Garmin needs re-auth, but TELEGRAM_CHAT_ID is unset; skipping alert."
      );
      return;
    }

    const appBaseUrl = getAppBaseUrl();
    const alertText = `Garmin session expired and needs re-authentication. Re-run \`python3 scripts/garmin-auth-seed.py --url ${appBaseUrl} --sync-now\` when convenient, then confirm status in the Control Room (${appBaseUrl}).`;

    const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (botToken) {
      const response = await fetch(
        `https://api.telegram.org/bot${botToken}/sendMessage`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text: alertText }),
        }
      );
      if (response.ok) {
        return;
      }
      console.warn(
        `[daytime-garmin-sweep] Direct Telegram sendMessage failed (${response.status}); falling back to channel.`
      );
    }

    waitUntil(
      to(telegram, { chatId }).send(
        `Garmin re-auth alert: reply with exactly this one concise line and call no tools:\n${alertText}`,
        { auth: appAuth }
      )
    );
  },
});
