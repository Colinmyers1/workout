import { defineSchedule } from "eve/schedules";
import telegram from "../channels/telegram";

export default defineSchedule({
  cron: "45 6 * * *",
  timezone: "America/New_York",
  async run({ to, waitUntil, appAuth }) {
    const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
    if (!chatId) {
      console.warn(
        "[morning-dispatch] TELEGRAM_CHAT_ID is unset; skipping Telegram dispatch."
      );
      return;
    }

    waitUntil(
      to(telegram, { chatId }).send(
        [
          "Morning Dispatch (6:45 AM ET): Follow the full morning protocol:",
          "1. Call `garmin_sync` with `mode: \"daily\"`.",
          "2. Call `benchmarks_db` with `action: \"get_context\"`.",
          "3. If today is marked as a rest day (`appState.restDayDate === todayEt`), call `no_reply` with reason `planned_rest_day`.",
          "4. Otherwise apply the 2-week wake-up ramp (`rampModeEnabled && rampCompletedMornings < 7` -> max 10m `streak-saver` or `mobility-recovery`), sleep downgrade (`<6.0h`), HRV drop (`>=15%` -> `mobility-recovery`), active OKRs, and 14-day trainer notes.",
          "5. Load the matching skill via `eve__skill` (`strength-weights`, `cardio-hiit`, `mobility-recovery`, `core-stability`, or `streak-saver`).",
          "6. Call `create_session` to persist today's fresh workout and obtain its `/s/<sessionId>` URL.",
          "7. Send the Stoic morning dispatch strictly UNDER 50 WORDS with the player URL, one grounded data cue, and a brief reminder to reply \"tonight\" to defer. If `syncResult.status === \"needs_reauth\"` and `syncResult.shouldAlert === true`, add one calm line noting Garmin needs re-auth via `scripts/garmin-auth-seed.py` (status on `/`).",
        ].join("\n"),
        { auth: appAuth }
      )
    );
  },
});
