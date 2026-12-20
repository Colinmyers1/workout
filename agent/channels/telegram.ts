import { defaultTelegramAuth, telegramChannel } from "eve/channels/telegram";

export default telegramChannel({
  botUsername: process.env.TELEGRAM_BOT_USERNAME?.trim() || "pathfit_coach_bot",
  onMessage(_ctx, message) {
    const allowedUserId = process.env.TELEGRAM_ALLOWED_USER_ID?.trim();
    if (!allowedUserId) {
      return null;
    }
    if (message.chat.type !== "private") {
      return null;
    }
    const senderId =
      message.from?.id !== undefined ? String(message.from.id) : "";
    if (!senderId || senderId !== allowedUserId) {
      return null;
    }
    const auth = defaultTelegramAuth(message);
    if (!auth) {
      return null;
    }
    return { auth };
  },
});
