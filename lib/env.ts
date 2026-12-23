import os from "node:os";
import path from "node:path";

const DEFAULT_TIMEZONE = "America/New_York";
const DEFAULT_APP_BASE_URL = "http://127.0.0.1:3000";
const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_OLLAMA_MODEL = "qwen3.5:9b";
const DEFAULT_GARMIN_API_BASE_URL = "https://personal.connectapi.garmin.com";
const DEFAULT_YOUTUBE_API_BASE_URL = "https://www.googleapis.com";
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "127.0.0.1" ||
    lower === "localhost" ||
    lower === "::1" ||
    lower === "[::1]"
  );
}

function isLoopbackBaseUrl(raw: string): boolean {
  if (!raw || CONTROL_CHAR_RE.test(raw)) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function isValidCalendarDateString(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) {
    return false;
  }
  const [yStr, mStr, dStr] = raw.split("-");
  const y = Number.parseInt(yStr, 10);
  const m = Number.parseInt(mStr, 10);
  const d = Number.parseInt(dStr, 10);
  if (y < 2020 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Single consolidated fail-closed check (W-4).
 * Returns true if running in production, any Vercel env (even whitespace-only VERCEL_ENV),
 * or when APP_BASE_URL is explicitly configured to a non-loopback or unparseable URL.
 */
export function isHostedOrProductionEnv(): boolean {
  if (process.env.NODE_ENV === "production") {
    return true;
  }
  if (process.env.VERCEL === "1" || Boolean(process.env.VERCEL?.trim())) {
    return true;
  }
  if (process.env.VERCEL_ENV !== undefined && process.env.VERCEL_ENV !== "") {
    return true;
  }
  const configuredBase = process.env.APP_BASE_URL?.trim();
  if (configuredBase && !isLoopbackBaseUrl(configuredBase)) {
    return true;
  }
  return false;
}

export function getAppBaseUrl(): string {
  const configured = process.env.APP_BASE_URL?.trim();
  if (configured) {
    return stripTrailingSlash(configured);
  }
  return DEFAULT_APP_BASE_URL;
}

/**
 * Strict loopback-only dev bypass flag.
 * Active ONLY when !isHostedOrProductionEnv() AND APP_BASE_URL is strictly loopback.
 * Callers must also verify the incoming request Host header is strictly loopback.
 */
export function isDevBypassAuthEnabled(): boolean {
  if (process.env.PATHFIT_DEV_BYPASS_AUTH !== "1") {
    return false;
  }
  if (isHostedOrProductionEnv()) {
    return false;
  }
  return isLoopbackBaseUrl(getAppBaseUrl());
}

export function getAllowedOwnerEmail(): string | null {
  const email = process.env.PATHFIT_OWNER_EMAIL?.trim().toLowerCase();
  return email && email.length > 0 ? email : null;
}

export function getPathFitDbPath(): string {
  const configured = process.env.PATHFIT_DB_PATH?.trim();
  if (configured) {
    return configured;
  }
  return path.join(
    os.homedir(),
    "Library",
    "Application Support",
    "PathFit",
    "pathfit.db"
  );
}

export function getTimezone(): string {
  const tz = process.env.PATHFIT_TZ?.trim();
  return tz && tz.length > 0 ? tz : DEFAULT_TIMEZONE;
}

export type NotifierMode = "none" | "webpush";

export function getNotifierMode(): NotifierMode {
  const raw = process.env.PATHFIT_NOTIFIER?.trim().toLowerCase();
  if (raw === "webpush") {
    return "webpush";
  }
  return "none";
}

export type LlmMode = "ollama" | "none";

export function getLlmMode(): LlmMode {
  const raw = process.env.PATHFIT_LLM_MODE?.trim().toLowerCase();
  if (raw === "ollama") {
    return "ollama";
  }
  return "none";
}

export function getOllamaBaseUrl(): string {
  const raw = process.env.OLLAMA_BASE_URL?.trim();
  return raw && raw.length > 0
    ? stripTrailingSlash(raw)
    : DEFAULT_OLLAMA_BASE_URL;
}

export function getOllamaModel(): string {
  const raw = process.env.OLLAMA_MODEL?.trim();
  return raw && raw.length > 0 ? raw : DEFAULT_OLLAMA_MODEL;
}

export function getGarminKeyExpiresAt(): string | null {
  const raw = process.env.GARMIN_KEY_EXPIRES_AT?.trim();
  if (!raw || !isValidCalendarDateString(raw)) {
    return null;
  }
  return raw;
}

export function getGarminApiBaseUrl(): string {
  const raw = process.env.GARMIN_API_BASE_URL?.trim();
  return raw && raw.length > 0
    ? stripTrailingSlash(raw)
    : DEFAULT_GARMIN_API_BASE_URL;
}

export function getYouTubeApiBaseUrl(): string {
  const raw = process.env.YOUTUBE_API_BASE_URL?.trim();
  return raw && raw.length > 0
    ? stripTrailingSlash(raw)
    : DEFAULT_YOUTUBE_API_BASE_URL;
}
