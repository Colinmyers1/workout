import { createHash } from "node:crypto";
import { z } from "zod";
import {
  addDaysToIsoDate,
  daysBetweenIsoDates,
  getEasternDateString,
  isValidIsoCalendarDate,
} from "./coaching-rules";
import { getGarminApiBaseUrl, getGarminKeyExpiresAt } from "./env";
import { KEYCHAIN_SERVICES, readSecret } from "./keychain";
import {
  isSafeHttpUrl,
  readBoundedBodyText,
  readBoundedJson,
} from "./security";

export const GRAMS_PER_LB = 453.59237;
export const MAX_GARMIN_ACTIVITIES = 200;
export const MAX_ACTIVITY_NAME_CHARS = 240;
export const MAX_GARMIN_RESPONSE_BYTES = 1_048_576; // 1 MB
export const GARMIN_FETCH_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_BUFFER_MS = 60 * 60_000; // renew when < 60 min remaining
const DEFAULT_TOKEN_TTL_MS = 23 * 60 * 60_000;

// Isolated path constants so unverified Personal API endpoint paths can be updated in 1 line.
export const GARMIN_ENDPOINTS = {
  token: "/personalapitoken-service/personal-api/personal-api-key/token",
  hrvDaily: (startDate: string, endDate: string) =>
    `/hrv-service/hrv/daily/${encodeURIComponent(startDate)}/${encodeURIComponent(endDate)}`,
  activitiesSearch: (start = 0, limit = MAX_GARMIN_ACTIVITIES) =>
    `/activitylist-service/activities/search/activities?start=${start}&limit=${limit}`,
  weightAll: (startDate: string, endDate: string) =>
    `/weight-service/weight/all/${encodeURIComponent(startDate)}/${encodeURIComponent(endDate)}`,
  maxMetDaily: (startDate: string, endDate: string) =>
    `/metrics-service/metrics/maxmet/daily/${encodeURIComponent(startDate)}/${encodeURIComponent(endDate)}`,
  userSummaryDaily: (date: string) =>
    `/usersummary-service/usersummary/daily?calendarDate=${encodeURIComponent(date)}`,
  sleepDaily: (date: string) =>
    `/sleep-service/sleep/dailySleepData?date=${encodeURIComponent(date)}`,
} as const;

const STRENGTH_KEYWORDS = [
  "strength",
  "weight_training",
  "weights",
  "resistance",
  "bodyweight",
  "calisthenics",
  "functional_strength",
  "crossfit",
] as const;

const MOBILITY_KEYWORDS = [
  "yoga",
  "pilates",
  "stretch",
  "mobility",
  "breathwork",
  "flexibility",
  "foam_roll",
] as const;

const CARDIO_KEYWORDS = [
  "running",
  "run",
  "treadmill",
  "trail",
  "track",
  "cycling",
  "bike",
  "biking",
  "virtual_ride",
  "spinning",
  "walking",
  "walk",
  "hiking",
  "hike",
  "swim",
  "rowing",
  "row",
  "elliptical",
  "stair",
  "cardio",
  "hiit",
  "aerobic",
  "jump_rope",
  "dance",
  "kickbox",
  "boxing",
  "tennis",
  "pickleball",
  "basketball",
  "soccer",
  "skating",
  "ski",
  "kayak",
  "paddle",
] as const;

export type GarminApiErrorCode =
  | "invalid_url"
  | "auth_expired"
  | "rate_limited"
  | "timeout"
  | "redirect_blocked"
  | "network_error"
  | "response_too_large"
  | "invalid_response"
  | "http_5xx"
  | "http_error"
  | "all_endpoints_unavailable";

export interface GarminActivityInput {
  garminActivityId: string;
  localDate: string;
  startedAt?: string | null;
  category: "strength" | "cardio" | "mobility" | "other";
  durationSec: number;
  avgHr?: number | null;
  calories?: number | null;
  /**
   * Accepted only on manual/push input for optional in-memory classification;
   * NEVER persisted into `activity_logs.trainer_note`.
   */
  name?: string | null;
}

export interface GarminDailyPayload {
  localDate?: string;
  sleepHours?: number | null;
  hrv?: number | null;
  baselineHrv?: number | null;
  weeklyIntensityMins?: number | null;
  activities?: GarminActivityInput[];
}

export interface GarminBaselinePayload {
  capturedAt?: string;
  weightLbs?: number | null;
  vo2Max?: number | null;
  restingHr?: number | null;
  avgWeeklyIntensityMins?: number | null;
  baselineHrv?: number | null;
  benchmarksJson?: Record<string, unknown> | null;
}

export interface GarminPersonalApiOptions {
  apiKey?: string;
  baseUrl?: string;
  now?: Date;
  localDate?: string;
  fetchImpl?: typeof fetch;
}

export type GarminPersonalFetchResult<T> =
  | { ok: true; data: T; warnings: string[] }
  | { ok: false; status: "unconfigured" }
  | { ok: false; status: "needs_reauth"; errorCode: "auth_expired" }
  | { ok: false; status: "error"; errorCode: GarminApiErrorCode };

interface CachedJwt {
  token: string;
  expiresAtMs: number;
}

const tokenCache = new Map<string, CachedJwt>();

export function clearGarminTokenCacheForTests(): void {
  tokenCache.clear();
}

export function getGarminKeyExpiryInfo(now: Date = new Date()): {
  expiresAt: string | null;
  daysRemaining: number | null;
  shouldWarn: boolean;
} {
  const expiresAt = getGarminKeyExpiresAt();
  if (!expiresAt) {
    return { expiresAt: null, daysRemaining: null, shouldWarn: false };
  }
  const todayEt = getEasternDateString(now);
  const daysRemaining = daysBetweenIsoDates(todayEt, expiresAt);
  return {
    expiresAt,
    daysRemaining,
    shouldWarn: daysRemaining <= 14,
  };
}

/**
 * Converts Garmin weight (grams) to pounds (lbs).
 * Rejects out-of-bounds values (< 50 or > 500 lbs, e.g. accidental kg payload) by returning null.
 */
export function gramsToValidatedLbs(grams: unknown): number | null {
  if (typeof grams !== "number" || !Number.isFinite(grams) || grams <= 0) {
    return null;
  }
  const lbs = Math.round((grams / GRAMS_PER_LB) * 10) / 10;
  if (lbs < 50 || lbs > 500) {
    return null;
  }
  return lbs;
}

export function classifyGarminActivityCategory(
  typeKeyRaw: string | null | undefined,
  activityNameRaw: string | null | undefined
): "strength" | "cardio" | "mobility" | "other" {
  const typeKey = (typeKeyRaw ?? "").toLowerCase();
  const truncatedName = (activityNameRaw ?? "")
    .slice(0, MAX_ACTIVITY_NAME_CHARS)
    .toLowerCase();
  const haystack = `${typeKey} ${truncatedName}`;

  if (
    STRENGTH_KEYWORDS.some((kw) => typeKey.includes(kw)) ||
    truncatedName.includes("strength")
  ) {
    return "strength";
  }
  if (MOBILITY_KEYWORDS.some((kw) => typeKey.includes(kw))) {
    return "mobility";
  }
  if (CARDIO_KEYWORDS.some((kw) => typeKey.includes(kw))) {
    return "cardio";
  }
  if (
    haystack.includes("yoga") ||
    haystack.includes("pilates") ||
    haystack.includes("mobility") ||
    haystack.includes("stretch")
  ) {
    return "mobility";
  }
  if (
    haystack.includes("run") ||
    haystack.includes("walk") ||
    haystack.includes("cycle") ||
    haystack.includes("bike") ||
    haystack.includes("swim") ||
    haystack.includes("row") ||
    haystack.includes("hiit")
  ) {
    return "cardio";
  }
  return "other";
}

function classifyFetchError(err: unknown): GarminApiErrorCode {
  if (err && typeof err === "object") {
    const name = "name" in err ? String(err.name) : "";
    const msg = "message" in err ? String(err.message).toLowerCase() : "";
    const cause =
      "cause" in err && err.cause && typeof err.cause === "object" && "message" in err.cause
        ? String(err.cause.message).toLowerCase()
        : "";
    if (name === "TimeoutError" || name === "AbortError") {
      return "timeout";
    }
    if (msg.includes("redirect") || cause.includes("redirect")) {
      return "redirect_blocked";
    }
  }
  return "network_error";
}

function decodeJwtExpiryMs(jwt: string, nowMs: number): number {
  const parts = jwt.split(".");
  if (parts.length !== 3) {
    return nowMs + DEFAULT_TOKEN_TTL_MS;
  }
  try {
    const payloadJson = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(payloadJson) as { exp?: unknown };
    if (typeof parsed.exp === "number" && Number.isFinite(parsed.exp)) {
      return parsed.exp * 1000;
    }
  } catch {
    // Fall back to default TTL when JWT payload is opaque or unparseable
  }
  return nowMs + DEFAULT_TOKEN_TTL_MS;
}

function cacheKeyFor(baseUrl: string, apiKey: string): string {
  const keyHash = createHash("sha256").update(apiKey, "utf8").digest("hex");
  return `${baseUrl}::${keyHash}`;
}

const tokenJsonSchema = z.object({
  token: z.string().min(10).optional(),
  access_token: z.string().min(10).optional(),
  jwt: z.string().min(10).optional(),
});

async function mintBearerJwt(
  baseUrl: string,
  apiKey: string,
  nowMs: number,
  fetchImpl: typeof fetch
): Promise<
  | { ok: true; token: string }
  | { ok: false; status: "needs_reauth"; errorCode: "auth_expired" }
  | { ok: false; status: "error"; errorCode: GarminApiErrorCode }
> {
  const key = cacheKeyFor(baseUrl, apiKey);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAtMs - nowMs > TOKEN_REFRESH_BUFFER_MS) {
    return { ok: true, token: cached.token };
  }

  let response: Response;
  try {
    response = await fetchImpl(new URL(GARMIN_ENDPOINTS.token, baseUrl), {
      method: "POST",
      headers: {
        authorization: `ApiKey ${apiKey}`,
        accept: "application/json, text/plain",
      },
      redirect: "error",
      signal: AbortSignal.timeout(GARMIN_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, status: "error", errorCode: classifyFetchError(err) };
  }

  if (response.status === 401 || response.status === 403) {
    tokenCache.delete(key);
    return { ok: false, status: "needs_reauth", errorCode: "auth_expired" };
  }
  if (response.status === 429) {
    return { ok: false, status: "error", errorCode: "rate_limited" };
  }
  if (response.status >= 500) {
    return { ok: false, status: "error", errorCode: "http_5xx" };
  }
  if (!response.ok) {
    return { ok: false, status: "error", errorCode: "http_error" };
  }

  const body = await readBoundedBodyText(response, MAX_GARMIN_RESPONSE_BYTES);
  if (!body.ok) {
    return {
      ok: false,
      status: "error",
      errorCode:
        body.status === 413 ? "response_too_large" : "invalid_response",
    };
  }

  let token: string | null = null;
  const trimmed = body.text.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = tokenJsonSchema.safeParse(JSON.parse(trimmed));
      if (parsed.success) {
        token =
          parsed.data.token ??
          parsed.data.access_token ??
          parsed.data.jwt ??
          null;
      }
    } catch {
      return { ok: false, status: "error", errorCode: "invalid_response" };
    }
  } else if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed)) {
    token = trimmed;
  }

  if (!token) {
    return { ok: false, status: "error", errorCode: "invalid_response" };
  }

  tokenCache.set(key, {
    token,
    expiresAtMs: decodeJwtExpiryMs(token, nowMs),
  });
  return { ok: true, token };
}

type EndpointResult =
  | { ok: true; data: unknown }
  | { ok: true; missing: true }
  | { ok: false; status: "needs_reauth"; errorCode: "auth_expired" }
  | { ok: false; status: "error"; errorCode: GarminApiErrorCode };

async function fetchGarminJson(
  baseUrl: string,
  apiKey: string,
  pathWithQuery: string,
  nowMs: number,
  fetchImpl: typeof fetch,
  allowNotFound = false
): Promise<EndpointResult> {
  const key = cacheKeyFor(baseUrl, apiKey);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const auth = await mintBearerJwt(baseUrl, apiKey, nowMs, fetchImpl);
    if (!auth.ok) {
      return auth;
    }

    let response: Response;
    try {
      response = await fetchImpl(new URL(pathWithQuery, baseUrl), {
        method: "GET",
        headers: {
          authorization: `Bearer ${auth.token}`,
          accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(GARMIN_FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      return { ok: false, status: "error", errorCode: classifyFetchError(err) };
    }

    // Rotate/re-mint once on 401 in case cached JWT expired or key rotated server-side.
    if (response.status === 401 && attempt === 0) {
      tokenCache.delete(key);
      continue;
    }

    if (response.status === 401 || response.status === 403) {
      tokenCache.delete(key);
      return { ok: false, status: "needs_reauth", errorCode: "auth_expired" };
    }
    if (response.status === 429) {
      return { ok: false, status: "error", errorCode: "rate_limited" };
    }
    if (allowNotFound && (response.status === 404 || response.status === 400)) {
      return { ok: true, missing: true };
    }
    if (response.status >= 500) {
      return { ok: false, status: "error", errorCode: "http_5xx" };
    }
    if (!response.ok) {
      return { ok: false, status: "error", errorCode: "http_error" };
    }

    const parsed = await readBoundedJson(response, MAX_GARMIN_RESPONSE_BYTES);
    if (!parsed.ok) {
      return { ok: false, status: "error", errorCode: parsed.reason };
    }
    return { ok: true, data: parsed.data };
  }

  return { ok: false, status: "needs_reauth", errorCode: "auth_expired" };
}

function finiteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

const hrvSummarySchema = z
  .object({
    calendarDate: z.string().optional(),
    lastNightAvg: z.number().finite().nullable().optional(),
    lastNight: z.number().finite().nullable().optional(),
    weeklyAvg: z.number().finite().nullable().optional(),
    baseline: z
      .object({
        balancedLow: z.number().finite().nullable().optional(),
        balancedUpper: z.number().finite().nullable().optional(),
        markerValue: z.number().finite().nullable().optional(),
      })
      .partial()
      .nullable()
      .optional(),
  })
  .passthrough();

function parseHrv(raw: unknown): {
  hrv: number | null;
  baselineHrv: number | null;
} {
  let summaries: z.infer<typeof hrvSummarySchema>[] = [];
  if (Array.isArray(raw)) {
    const arrParsed = z.array(hrvSummarySchema).safeParse(raw);
    if (arrParsed.success) summaries = arrParsed.data;
  } else if (raw && typeof raw === "object") {
    const container = z
      .object({ hrvSummaries: z.array(hrvSummarySchema).optional() })
      .passthrough()
      .safeParse(raw);
    if (container.success && container.data.hrvSummaries) {
      summaries = container.data.hrvSummaries;
    } else {
      const single = hrvSummarySchema.safeParse(raw);
      if (single.success) summaries = [single.data];
    }
  }

  if (summaries.length === 0) {
    return { hrv: null, baselineHrv: null };
  }

  const latest = summaries[summaries.length - 1];
  const rawHrv = finiteNumber(latest.lastNightAvg) ?? finiteNumber(latest.lastNight);
  const hrv =
    rawHrv !== null && rawHrv >= 0 && rawHrv <= 400
      ? Math.round(rawHrv * 10) / 10
      : null;

  const low = finiteNumber(latest.baseline?.balancedLow);
  const high = finiteNumber(latest.baseline?.balancedUpper);
  const marker = finiteNumber(latest.baseline?.markerValue);
  const weekly = finiteNumber(latest.weeklyAvg);

  let rawBaseline: number | null = null;
  if (low !== null && high !== null) {
    rawBaseline = (low + high) / 2;
  } else if (marker !== null) {
    rawBaseline = marker;
  } else if (weekly !== null) {
    rawBaseline = weekly;
  }

  const baselineHrv =
    rawBaseline !== null && rawBaseline >= 15 && rawBaseline <= 200
      ? Math.round(rawBaseline * 10) / 10
      : null;

  return { hrv, baselineHrv };
}

const sleepSchema = z
  .object({
    dailySleepDTO: z
      .object({ sleepTimeSeconds: z.number().finite().nullable().optional() })
      .passthrough()
      .nullable()
      .optional(),
    sleepTimeSeconds: z.number().finite().nullable().optional(),
  })
  .passthrough();

function parseSleepHours(raw: unknown): number | null {
  const parsed = sleepSchema.safeParse(raw);
  if (!parsed.success) return null;
  const sec =
    finiteNumber(parsed.data.dailySleepDTO?.sleepTimeSeconds) ??
    finiteNumber(parsed.data.sleepTimeSeconds);
  if (sec === null || sec < 0) return null;
  const hours = Math.round((sec / 3600) * 100) / 100;
  return hours >= 0 && hours <= 24 ? hours : null;
}

const dailySummarySchema = z
  .object({
    moderateIntensityMinutes: z.number().finite().nullable().optional(),
    vigorousIntensityMinutes: z.number().finite().nullable().optional(),
    intensityMinutesModerate: z.number().finite().nullable().optional(),
    intensityMinutesVigorous: z.number().finite().nullable().optional(),
    restingHeartRate: z.number().finite().nullable().optional(),
    restingHeartRateBpm: z.number().finite().nullable().optional(),
  })
  .passthrough();

function parseDailySummary(raw: unknown): {
  weeklyIntensityMins: number | null;
  restingHr: number | null;
} {
  const candidate = Array.isArray(raw) ? raw[raw.length - 1] : raw;
  const parsed = dailySummarySchema.safeParse(candidate);
  if (!parsed.success) {
    return { weeklyIntensityMins: null, restingHr: null };
  }
  const mod =
    finiteNumber(parsed.data.moderateIntensityMinutes) ??
    finiteNumber(parsed.data.intensityMinutesModerate);
  const vig =
    finiteNumber(parsed.data.vigorousIntensityMinutes) ??
    finiteNumber(parsed.data.intensityMinutesVigorous);

  let weeklyIntensityMins: number | null = null;
  if (mod !== null || vig !== null) {
    const total = Math.round(Math.max(0, mod ?? 0) + 2 * Math.max(0, vig ?? 0));
    weeklyIntensityMins = total >= 0 && total <= 10080 ? total : null;
  }

  const rhrRaw =
    finiteNumber(parsed.data.restingHeartRate) ??
    finiteNumber(parsed.data.restingHeartRateBpm);
  const restingHr =
    rhrRaw !== null && Math.round(rhrRaw) >= 25 && Math.round(rhrRaw) <= 160
      ? Math.round(rhrRaw)
      : null;

  return { weeklyIntensityMins, restingHr };
}

const activityItemSchema = z
  .object({
    activityId: z.union([z.string(), z.number()]),
    activityName: z.string().nullable().optional(),
    activityType: z
      .object({ typeKey: z.string().nullable().optional() })
      .passthrough()
      .nullable()
      .optional(),
    startTimeGMT: z.string().nullable().optional(),
    startTimeLocal: z.string().nullable().optional(),
    duration: z.number().finite().nullable().optional(),
    averageHR: z.number().finite().nullable().optional(),
    calories: z.number().finite().nullable().optional(),
  })
  .passthrough();

function normalizeStartTimestamp(
  gmt: string | null | undefined,
  local: string | null | undefined
): string | null {
  const rawCandidate = gmt?.trim() || local?.trim() || "";
  if (!rawCandidate) return null;
  const iso = rawCandidate.replace(" ", "T");
  const withZone =
    iso.endsWith("Z") || /[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`;
  const ms = Date.parse(withZone);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function parseActivities(
  raw: unknown,
  fallbackDate: string
): GarminActivityInput[] {
  const listRaw = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && "activities" in raw && Array.isArray((raw as { activities: unknown }).activities)
      ? (raw as { activities: unknown[] }).activities
      : [];

  const results: GarminActivityInput[] = [];
  for (const entry of listRaw.slice(0, MAX_GARMIN_ACTIVITIES)) {
    const parsed = activityItemSchema.safeParse(entry);
    if (!parsed.success) continue;
    const item = parsed.data;
    const id = String(item.activityId).trim();
    if (!id || id.length > 120 || !/^[A-Za-z0-9._-]+$/.test(id)) continue;

    const startedAt = normalizeStartTimestamp(
      item.startTimeGMT,
      item.startTimeLocal
    );
    const localCandidate = item.startTimeLocal?.trim().slice(0, 10) ?? "";
    const derivedDate = isValidIsoCalendarDate(localCandidate)
      ? localCandidate
      : startedAt
        ? getEasternDateString(new Date(startedAt))
        : fallbackDate;

    const durationRaw = finiteNumber(item.duration);
    const durationSec =
      durationRaw !== null
        ? Math.max(0, Math.min(86400, Math.round(durationRaw)))
        : 0;

    const avgHrRaw = finiteNumber(item.averageHR);
    const avgHr =
      avgHrRaw !== null && Math.round(avgHrRaw) >= 25 && Math.round(avgHrRaw) <= 260
        ? Math.round(avgHrRaw)
        : null;

    const caloriesRaw = finiteNumber(item.calories);
    const calories =
      caloriesRaw !== null && Math.round(caloriesRaw) >= 0 && Math.round(caloriesRaw) <= 20000
        ? Math.round(caloriesRaw)
        : null;

    // Truncate activityName strictly in memory for category classification; NEVER include in output!
    const category = classifyGarminActivityCategory(
      item.activityType?.typeKey,
      item.activityName
    );

    results.push({
      garminActivityId: id,
      localDate: derivedDate,
      startedAt,
      category,
      durationSec,
      avgHr,
      calories,
    });
  }
  return results;
}

const weightMeasurementSchema = z
  .object({
    weight: z.number().finite().nullable().optional(),
    date: z.union([z.number(), z.string()]).nullable().optional(),
  })
  .passthrough();

function parseWeightLbs(raw: unknown): {
  weightLbs: number | null;
  warning?: string;
} {
  let measurements: unknown[] = [];
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.dateWeightList)) {
      measurements = obj.dateWeightList;
    } else if (Array.isArray(obj.dailyWeightSummaries)) {
      for (const summary of obj.dailyWeightSummaries) {
        if (
          summary &&
          typeof summary === "object" &&
          "allWeightMetrics" in summary &&
          Array.isArray((summary as { allWeightMetrics: unknown[] }).allWeightMetrics)
        ) {
          measurements.push(
            ...(summary as { allWeightMetrics: unknown[] }).allWeightMetrics
          );
        }
      }
    }
  } else if (Array.isArray(raw)) {
    measurements = raw;
  }

  for (let i = measurements.length - 1; i >= 0; i -= 1) {
    const parsed = weightMeasurementSchema.safeParse(measurements[i]);
    if (!parsed.success || parsed.data.weight === undefined || parsed.data.weight === null) {
      continue;
    }
    const lbs = gramsToValidatedLbs(parsed.data.weight);
    if (lbs !== null) {
      return { weightLbs: lbs };
    }
    return { weightLbs: null, warning: "weight_out_of_range" };
  }
  return { weightLbs: null };
}

const maxMetEntrySchema = z
  .object({
    generic: z
      .object({
        vo2MaxPreciseValue: z.number().finite().nullable().optional(),
        vo2MaxValue: z.number().finite().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    cycling: z
      .object({
        vo2MaxPreciseValue: z.number().finite().nullable().optional(),
        vo2MaxValue: z.number().finite().nullable().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    vo2MaxPreciseValue: z.number().finite().nullable().optional(),
    vo2MaxValue: z.number().finite().nullable().optional(),
  })
  .passthrough();

function parseVo2Max(raw: unknown): number | null {
  const entries = Array.isArray(raw) ? raw : raw ? [raw] : [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const parsed = maxMetEntrySchema.safeParse(entries[i]);
    if (!parsed.success) continue;
    const item = parsed.data;
    const candidates = [
      item.generic?.vo2MaxPreciseValue,
      item.generic?.vo2MaxValue,
      item.cycling?.vo2MaxPreciseValue,
      item.cycling?.vo2MaxValue,
      item.vo2MaxPreciseValue,
      item.vo2MaxValue,
    ];
    for (const c of candidates) {
      const val = finiteNumber(c);
      if (val !== null && val >= 10 && val <= 100) {
        return Math.round(val * 10) / 10;
      }
    }
  }
  return null;
}

function resolveApiConfig(options?: GarminPersonalApiOptions):
  | { ok: true; apiKey: string; baseUrl: string; fetchImpl: typeof fetch }
  | { ok: false; status: "unconfigured" }
  | { ok: false; status: "error"; errorCode: "invalid_url" } {
  const apiKey =
    options?.apiKey?.trim() ||
    readSecret({
      envVar: "GARMIN_PERSONAL_API_KEY",
      keychainService: KEYCHAIN_SERVICES.garminKey,
    });
  if (!apiKey) {
    return { ok: false, status: "unconfigured" };
  }

  const baseUrl = (options?.baseUrl?.trim() || getGarminApiBaseUrl()).replace(
    /\/+$/,
    ""
  );
  if (!isSafeHttpUrl(baseUrl)) {
    return { ok: false, status: "error", errorCode: "invalid_url" };
  }

  return {
    ok: true,
    apiKey,
    baseUrl,
    fetchImpl: options?.fetchImpl ?? fetch,
  };
}

export async function fetchGarminDailyFromPersonalApi(
  options?: GarminPersonalApiOptions
): Promise<GarminPersonalFetchResult<GarminDailyPayload>> {
  const config = resolveApiConfig(options);
  if (!config.ok) return config;

  const now = options?.now ?? new Date();
  const endDate = options?.localDate ?? getEasternDateString(now);
  if (!isValidIsoCalendarDate(endDate)) {
    return { ok: false, status: "error", errorCode: "invalid_response" };
  }
  const startDate = addDaysToIsoDate(endDate, -1);
  const warnings: string[] = [];

  const hrvRes = await fetchGarminJson(
    config.baseUrl,
    config.apiKey,
    GARMIN_ENDPOINTS.hrvDaily(startDate, endDate),
    now.getTime(),
    config.fetchImpl,
    true
  );
  if (!hrvRes.ok) return hrvRes;

  const sleepRes = await fetchGarminJson(
    config.baseUrl,
    config.apiKey,
    GARMIN_ENDPOINTS.sleepDaily(endDate),
    now.getTime(),
    config.fetchImpl,
    true
  );
  if (!sleepRes.ok) return sleepRes;

  const summaryRes = await fetchGarminJson(
    config.baseUrl,
    config.apiKey,
    GARMIN_ENDPOINTS.userSummaryDaily(endDate),
    now.getTime(),
    config.fetchImpl,
    true
  );
  if (!summaryRes.ok) return summaryRes;

  const actsRes = await fetchGarminJson(
    config.baseUrl,
    config.apiKey,
    GARMIN_ENDPOINTS.activitiesSearch(0, MAX_GARMIN_ACTIVITIES),
    now.getTime(),
    config.fetchImpl,
    true
  );
  if (!actsRes.ok) return actsRes;

  if (
    "missing" in hrvRes &&
    "missing" in sleepRes &&
    "missing" in summaryRes &&
    "missing" in actsRes
  ) {
    return {
      ok: false,
      status: "error",
      errorCode: "all_endpoints_unavailable",
    };
  }

  const hrvParsed = "missing" in hrvRes ? { hrv: null, baselineHrv: null } : parseHrv(hrvRes.data);
  const sleepHours = "missing" in sleepRes ? null : parseSleepHours(sleepRes.data);
  const summaryParsed =
    "missing" in summaryRes
      ? { weeklyIntensityMins: null, restingHr: null }
      : parseDailySummary(summaryRes.data);
  const activities =
    "missing" in actsRes ? [] : parseActivities(actsRes.data, endDate);

  if ("missing" in sleepRes) warnings.push("sleep_unavailable");
  if ("missing" in summaryRes) warnings.push("summary_unavailable");

  return {
    ok: true,
    warnings,
    data: {
      localDate: endDate,
      sleepHours,
      hrv: hrvParsed.hrv,
      baselineHrv: hrvParsed.baselineHrv,
      weeklyIntensityMins: summaryParsed.weeklyIntensityMins,
      activities,
    },
  };
}

export async function fetchGarminBaselineFromPersonalApi(
  options?: GarminPersonalApiOptions
): Promise<GarminPersonalFetchResult<GarminBaselinePayload>> {
  const config = resolveApiConfig(options);
  if (!config.ok) return config;

  const now = options?.now ?? new Date();
  const endDate = options?.localDate ?? getEasternDateString(now);
  if (!isValidIsoCalendarDate(endDate)) {
    return { ok: false, status: "error", errorCode: "invalid_response" };
  }
  const startDate = addDaysToIsoDate(endDate, -30);
  const warnings: string[] = [];

  const hrvRes = await fetchGarminJson(
    config.baseUrl,
    config.apiKey,
    GARMIN_ENDPOINTS.hrvDaily(startDate, endDate),
    now.getTime(),
    config.fetchImpl,
    true
  );
  if (!hrvRes.ok) return hrvRes;

  const weightRes = await fetchGarminJson(
    config.baseUrl,
    config.apiKey,
    GARMIN_ENDPOINTS.weightAll(startDate, endDate),
    now.getTime(),
    config.fetchImpl,
    true
  );
  if (!weightRes.ok) return weightRes;

  const maxMetRes = await fetchGarminJson(
    config.baseUrl,
    config.apiKey,
    GARMIN_ENDPOINTS.maxMetDaily(startDate, endDate),
    now.getTime(),
    config.fetchImpl,
    true
  );
  if (!maxMetRes.ok) return maxMetRes;

  const summaryRes = await fetchGarminJson(
    config.baseUrl,
    config.apiKey,
    GARMIN_ENDPOINTS.userSummaryDaily(endDate),
    now.getTime(),
    config.fetchImpl,
    true
  );
  if (!summaryRes.ok) return summaryRes;

  const hrvParsed =
    "missing" in hrvRes ? { hrv: null, baselineHrv: null } : parseHrv(hrvRes.data);
  const weightParsed =
    "missing" in weightRes ? { weightLbs: null } : parseWeightLbs(weightRes.data);
  if (weightParsed.warning) warnings.push(weightParsed.warning);
  const vo2Max = "missing" in maxMetRes ? null : parseVo2Max(maxMetRes.data);
  if ("missing" in maxMetRes) warnings.push("maxmet_unavailable");
  const summaryParsed =
    "missing" in summaryRes
      ? { weeklyIntensityMins: null, restingHr: null }
      : parseDailySummary(summaryRes.data);

  return {
    ok: true,
    warnings,
    data: {
      capturedAt: endDate,
      weightLbs: weightParsed.weightLbs,
      vo2Max,
      restingHr: summaryParsed.restingHr,
      avgWeeklyIntensityMins: summaryParsed.weeklyIntensityMins,
      baselineHrv: hrvParsed.baselineHrv,
      benchmarksJson: null,
    },
  };
}
