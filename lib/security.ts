import { getAppBaseUrl } from "./env";

export const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, private, max-age=0",
  Pragma: "no-cache",
} as const;

const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{20,24}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const HOST_FORBIDDEN_RE = /[\s/\\@?#,]/;

export function isValidYouTubeVideoId(id: string): boolean {
  return typeof id === "string" && YOUTUBE_VIDEO_ID_RE.test(id);
}

export function isValidYouTubeChannelId(id: string): boolean {
  return typeof id === "string" && YOUTUBE_CHANNEL_ID_RE.test(id);
}

export function isValidSessionId(id: string): boolean {
  return typeof id === "string" && SESSION_ID_RE.test(id);
}

/**
 * Validates a real YYYY-MM-DD calendar date in 2020..2100.
 * Rejects impossible dates like 2026-02-29, 2026-04-31, 2026-99-99, and 0000-01-01.
 */
export function isValidIsoCalendarDate(raw: string): boolean {
  if (typeof raw !== "string" || !ISO_DATE_RE.test(raw)) {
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

export function isLoopbackHostname(hostname: string): boolean {
  if (typeof hostname !== "string" || !hostname) {
    return false;
  }
  const lower = hostname.trim().toLowerCase();
  return (
    lower === "127.0.0.1" ||
    lower === "localhost" ||
    lower === "::1" ||
    lower === "[::1]"
  );
}

function isBlockedMetadataOrLinkLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "0.0.0.0" ||
    lower === "::" ||
    lower === "metadata.google.internal" ||
    lower.startsWith("169.254.") ||
    lower.startsWith("fe80:") ||
    lower.startsWith("::ffff:169.254.") ||
    lower.startsWith("::ffff:a9fe:")
  ) {
    return true;
  }
  return false;
}

export function isLoopbackUrl(raw: string): boolean {
  if (typeof raw !== "string" || !raw.trim() || CONTROL_CHAR_RE.test(raw)) {
    return false;
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Validates outbound HTTP(S) URLs (W-2, A-15):
 * - Rejects control chars, userinfo (user:pass@), metadata/link-local hosts, and 0.0.0.0.
 * - Requires HTTPS for all non-loopback hosts.
 * - Allows HTTP strictly for loopback (localhost, 127.0.0.1, [::1]).
 */
export function isSafeHttpUrl(raw: string): boolean {
  if (typeof raw !== "string" || !raw.trim() || CONTROL_CHAR_RE.test(raw)) {
    return false;
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return false;
    }
    if (isBlockedMetadataOrLinkLocalHost(parsed.hostname)) {
      return false;
    }
    if (parsed.protocol === "http:" && !isLoopbackHostname(parsed.hostname)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts and validates the hostname from an HTTP Host header.
 * Returns null if malformed, contains multiple comma-joined values, userinfo, or path/query chars.
 */
export function parseHostHeaderHostname(hostHeader: string | null): string | null {
  if (!hostHeader || typeof hostHeader !== "string") {
    return null;
  }
  const trimmed = hostHeader.trim();
  if (
    !trimmed ||
    CONTROL_CHAR_RE.test(trimmed) ||
    HOST_FORBIDDEN_RE.test(trimmed) ||
    trimmed.includes("://")
  ) {
    return null;
  }
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Validates HTTP Host header against strict loopback OR the exact hostname of APP_BASE_URL.
 * Blocks DNS rebinding and spoofed Host headers.
 */
export function isAllowedHostHeader(
  hostHeader: string | null,
  configuredAppBaseUrl?: string
): boolean {
  const hostname = parseHostHeaderHostname(hostHeader);
  if (!hostname) {
    return false;
  }
  if (isLoopbackHostname(hostname)) {
    return true;
  }
  if (configuredAppBaseUrl) {
    try {
      const expectedHost = new URL(configuredAppBaseUrl).hostname.toLowerCase();
      return Boolean(expectedHost) && hostname === expectedHost;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Allows only "/" or "/s/<safe-session-id>" redirect/notification targets.
 * Blocks protocol-relative URLs, backslashes, control chars, percent-encoding tricks, and other paths.
 */
export function sanitizeRedirectPath(next: string | null | undefined): string {
  if (!next || typeof next !== "string") {
    return "/";
  }
  if (
    !next.startsWith("/") ||
    next.startsWith("//") ||
    next.includes("\\") ||
    next.includes("%") ||
    next.includes("://") ||
    CONTROL_CHAR_RE.test(next)
  ) {
    return "/";
  }

  let parsed: URL;
  try {
    parsed = new URL(next, "https://pathfit.local");
  } catch {
    return "/";
  }

  if (parsed.origin !== "https://pathfit.local") {
    return "/";
  }
  if (parsed.pathname === "/") {
    return "/";
  }
  if (parsed.pathname.startsWith("/s/")) {
    const sessionId = parsed.pathname.slice(3);
    if (!sessionId.includes("/") && isValidSessionId(sessionId)) {
      return parsed.pathname;
    }
  }
  return "/";
}

function getAllowedOrigins(request: Request): Set<string> {
  const allowed = new Set<string>();
  try {
    allowed.add(new URL(request.url).origin);
  } catch {
    // Ignore malformed request URL; caller fails closed if allowed stays empty
  }
  const hasConfiguredBase = Boolean(process.env.APP_BASE_URL?.trim());
  if (hasConfiguredBase) {
    try {
      allowed.add(new URL(getAppBaseUrl()).origin);
    } catch {
      // Ignore malformed configured APP_BASE_URL
    }
  }
  return allowed;
}

function parseOriginCandidate(raw: string): string | null {
  if (!raw || CONTROL_CHAR_RE.test(raw)) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (
      parsed.origin === "null" ||
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Fail-closed CSRF same-origin verifier (W-11, A-13).
 * Checks Sec-Fetch-Site -> Origin -> Referer; rejects when all three are missing.
 * Never trusts spoofable X-Forwarded-Host headers.
 */
export function verifySameOriginRequest(request: Request): boolean {
  const secFetchSite = request.headers
    .get("sec-fetch-site")
    ?.trim()
    .toLowerCase();
  if (secFetchSite === "cross-site") {
    return false;
  }

  const allowedOrigins = getAllowedOrigins(request);
  const originHeader = request.headers.get("origin")?.trim();
  if (originHeader) {
    const originValue = parseOriginCandidate(originHeader);
    return originValue !== null && allowedOrigins.has(originValue);
  }

  const refererHeader = request.headers.get("referer")?.trim();
  if (refererHeader) {
    const refererOrigin = parseOriginCandidate(refererHeader);
    return refererOrigin !== null && allowedOrigins.has(refererOrigin);
  }

  // Neither Origin nor Referer present: only allow explicit same-origin fetch metadata.
  return secFetchSite === "same-origin";
}

export function hasJsonContentType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  if (!raw) {
    return false;
  }
  const mediaType = raw.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

export async function readBoundedBodyText(
  source: {
    headers: Headers;
    body: ReadableStream<Uint8Array> | null;
    text: () => Promise<string>;
  },
  maxBytes: number
): Promise<
  { ok: true; text: string } | { ok: false; status: 400 | 413; error: string }
> {
  const contentLengthHeader = source.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, error: "Body too large" };
    }
  }

  if (source.body) {
    const reader = source.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return { ok: false, status: 413, error: "Body too large" };
          }
          chunks.push(value);
        }
      }
    } catch {
      return { ok: false, status: 400, error: "Failed to read body" };
    }
    return {
      ok: true,
      text: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8"),
    };
  }

  const raw = await source.text();
  if (Buffer.byteLength(raw, "utf8") > maxBytes) {
    return { ok: false, status: 413, error: "Body too large" };
  }
  return { ok: true, text: raw };
}

export async function readBoundedJson(
  response: Response,
  maxBytes: number
): Promise<
  { ok: true; data: unknown } | { ok: false; reason: "response_too_large" | "invalid_response" }
> {
  const readResult = await readBoundedBodyText(response, maxBytes);
  if (!readResult.ok) {
    return {
      ok: false,
      reason:
        readResult.status === 413 ? "response_too_large" : "invalid_response",
    };
  }
  try {
    return { ok: true, data: JSON.parse(readResult.text) };
  } catch {
    return { ok: false, reason: "invalid_response" };
  }
}

export async function readJsonBodyWithLimit(
  request: Request,
  maxBytes: number,
  options?: { allowEmpty?: boolean }
): Promise<
  { ok: true; data: unknown } | { ok: false; status: 400 | 413; error: string }
> {
  const readResult = await readBoundedBodyText(request, maxBytes);
  if (!readResult.ok) {
    return {
      ok: false,
      status: readResult.status,
      error:
        readResult.status === 413
          ? "Request body too large"
          : "Failed to read request body",
    };
  }

  if (!readResult.text.trim()) {
    if (options?.allowEmpty) {
      return { ok: true, data: undefined };
    }
    return { ok: false, status: 400, error: "Request body is required" };
  }

  try {
    return { ok: true, data: JSON.parse(readResult.text) };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON body" };
  }
}

export async function readOptionalJsonWithLimit(
  request: Request,
  maxBytes: number
): Promise<
  { ok: true; data: unknown } | { ok: false; status: 400 | 413; error: string }
> {
  return readJsonBodyWithLimit(request, maxBytes, { allowEmpty: true });
}
