import { defaultTelegramAuth, telegramChannel } from "eve/channels/telegram";

interface TelegramActorLike {
  readonly id?: string | number;
  readonly isBot?: boolean;
  readonly is_bot?: boolean;
}

interface TelegramChatLike {
  readonly id?: string | number;
  readonly type?: string;
}

export interface TelegramMessageAuthLike {
  readonly chat?: TelegramChatLike;
  readonly from?: TelegramActorLike;
}

export interface TelegramCallbackAuthLike {
  readonly from?: TelegramActorLike;
  readonly message?: {
    readonly chat?: TelegramChatLike;
  };
}

function getAllowedTelegramUserId(): string | null {
  const raw = process.env.TELEGRAM_ALLOWED_USER_ID?.trim();
  return raw && raw.length > 0 ? raw : null;
}

function isBotActor(actor: TelegramActorLike | undefined): boolean {
  return actor?.isBot === true || actor?.is_bot === true;
}

export function authorizeTelegramMessage(
  message: TelegramMessageAuthLike
): boolean {
  const allowedUserId = getAllowedTelegramUserId();
  if (!allowedUserId) {
    return false;
  }
  if (message?.chat?.type !== "private") {
    return false;
  }
  if (!message.from || isBotActor(message.from)) {
    return false;
  }
  if (message.from.id === undefined || message.chat.id === undefined) {
    return false;
  }
  return (
    String(message.from.id) === allowedUserId &&
    String(message.chat.id) === allowedUserId
  );
}

export function authorizeTelegramCallbackQuery(
  query: TelegramCallbackAuthLike
): boolean {
  const allowedUserId = getAllowedTelegramUserId();
  if (!allowedUserId) {
    return false;
  }
  if (!query?.from || isBotActor(query.from)) {
    return false;
  }
  if (query.from.id === undefined || String(query.from.id) !== allowedUserId) {
    return false;
  }
  const chat = query.message?.chat;
  if (chat) {
    if (chat.type !== undefined && chat.type !== "private") {
      return false;
    }
    if (chat.id !== undefined && String(chat.id) !== allowedUserId) {
      return false;
    }
  }
  return true;
}

export default telegramChannel({
  botUsername: process.env.TELEGRAM_BOT_USERNAME?.trim() || "pathfit_coach_bot",
  uploadPolicy: "disabled",
  onMessage(_ctx, message) {
    if (!authorizeTelegramMessage(message)) {
      return null;
    }
    const auth = defaultTelegramAuth(message);
    if (!auth) {
      return null;
    }
    return { auth };
  },
  async onCallbackQuery(ctx, query) {
    if (!authorizeTelegramCallbackQuery(query)) {
      await ctx.telegram.answerCallbackQuery({
        callbackQueryId: query.id,
        text: "Unauthorized.",
      });
      return;
    }
    await ctx.telegram.answerCallbackQuery({
      callbackQueryId: query.id,
      text: "Unsupported action.",
    });
  },
});
