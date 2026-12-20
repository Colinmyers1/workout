import { defineSchedule } from "eve/schedules";
import telegram from "../channels/telegram";

export default defineSchedule({
  cron: "0 18 * * 0",
  timezone: "America/New_York",
  async run({ to, waitUntil, appAuth }) {
    const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
    if (!chatId) {
      console.warn(
        "[sunday-review] TELEGRAM_CHAT_ID is unset; skipping Telegram dispatch."
      );
      return;
    }

    const [{ getDb }, { refreshYouTubeCatalog }] = await Promise.all([
      import("../../db"),
      import("../../lib/youtube-catalog"),
    ]);

    let catalogNote = "";
    try {
      const refresh = await refreshYouTubeCatalog(getDb());
      if (refresh.status === "skipped") {
        catalogNote = `YouTube catalog refresh skipped (${refresh.reason ?? "API key unset"}).`;
      } else {
        catalogNote = `YouTube catalog refreshed: +${refresh.added} added, ${refresh.updated} updated across ${refresh.channelsScanned} channels.`;
      }
    } catch (err) {
      catalogNote = `YouTube catalog refresh encountered an error: ${err instanceof Error ? err.message : "unknown error"}.`;
    }

    waitUntil(
      to(telegram, { chatId }).send(
        [
          `Sunday Review (6:00 PM ET): ${catalogNote}`,
          "1. Call `benchmarks_db` with `action: \"get_context\"` and `action: \"evaluate_plateaus\"`.",
          "2. Deliver a calm, concise Stoic weekly review covering:",
          "   - WHO intensity minutes grade vs. weekly target & weekly strength count",
          "   - Active OKR pace-to-target (ahead / on_track / behind / achieved)",
          "   - Progressive overload & plateau analysis (lifts ready for +5 lbs/tier up, or deload flags)",
          "   - One clear focus for next week (plus the catalog refresh note if videos were added).",
          "Keep it mobile-readable, data-grounded, and free of hype or guilt.",
        ].join("\n"),
        { auth: appAuth }
      )
    );
  },
});
