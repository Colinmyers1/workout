const DEFAULT_TIMEZONE = "America/New_York";
const DEFAULT_AI_GATEWAY_MODEL = "anthropic/claude-sonnet-4.6";

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

export function isProductionEnv(): boolean {
  return (
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production"
  );
}

/**
 * True in production AND any hosted Vercel runtime (including Preview deployments).
 */
export function isHostedOrProductionEnv(): boolean {
  return (
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL === "1" ||
    Boolean(process.env.VERCEL_ENV?.trim())
  );
}

export function isDevBypassAuthEnabled(): boolean {
  return !isHostedOrProductionEnv() && process.env.PATHFIT_DEV_BYPASS_AUTH === "1";
}

export function isDevEmailAuthEnabled(): boolean {
  return (
    !isHostedOrProductionEnv() && process.env.PATHFIT_ENABLE_DEV_EMAIL_AUTH === "1"
  );
}

export function getAppBaseUrl(): string {
  const configured =
    process.env.APP_BASE_URL?.trim() || process.env.BETTER_AUTH_URL?.trim();
  if (configured) {
    return stripTrailingSlash(configured);
  }
  const vercelUrl = process.env.VERCEL_URL?.trim();
  if (vercelUrl) {
    return stripTrailingSlash(
      vercelUrl.startsWith("http") ? vercelUrl : `https://${vercelUrl}`
    );
  }
  return "http://localhost:3000";
}

export function getAllowedOwnerEmail(): string | null {
  const email = process.env.ALLOWED_OWNER_EMAIL?.trim().toLowerCase();
  return email && email.length > 0 ? email : null;
}

export function getInternalSecret(): string | null {
  const secret = process.env.PATHFIT_INTERNAL_SECRET?.trim();
  return secret && secret.length > 0 ? secret : null;
}

/**
 * Returns the internal URL for the private Garmin Python service.
 * Prefers Vercel Services binding `GARMIN_INTERNAL_URL`, then local override `GARMIN_SERVICE_URL`.
 */
export function getGarminServiceUrl(): string | null {
  const raw =
    process.env.GARMIN_INTERNAL_URL?.trim() ||
    process.env.GARMIN_SERVICE_URL?.trim();
  return raw && raw.length > 0 ? stripTrailingSlash(raw) : null;
}

export function getTelegramChatId(): string | null {
  const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
  return chatId && chatId.length > 0 ? chatId : null;
}

export function getTelegramAllowedUserId(): string | null {
  const userId = process.env.TELEGRAM_ALLOWED_USER_ID?.trim();
  return userId && userId.length > 0 ? userId : null;
}

export function getTimezone(): string {
  const tz = process.env.PATHFIT_TZ?.trim();
  return tz && tz.length > 0 ? tz : DEFAULT_TIMEZONE;
}

export function getAiGatewayModel(): string {
  const model = process.env.AI_GATEWAY_MODEL?.trim();
  return model && model.length > 0 ? model : DEFAULT_AI_GATEWAY_MODEL;
}
