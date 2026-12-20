import { getAppBaseUrl } from "./env";

export const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, private, max-age=0",
  Pragma: "no-cache",
} as const;

const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{20,24}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function isValidYouTubeVideoId(id: string): boolean {
  return typeof id === "string" && YOUTUBE_VIDEO_ID_RE.test(id);
}

export function isValidYouTubeChannelId(id: string): boolean {
  return typeof id === "string" && YOUTUBE_CHANNEL_ID_RE.test(id);
}

export function isValidSessionId(id: string): boolean {
  return typeof id === "string" && SESSION_ID_RE.test(id);
}

export function isSafeHttpUrl(raw: string): boolean {
  if (typeof raw !== "string" || !raw.trim() || CONTROL_CHAR_RE.test(raw)) {
    return false;
  }
  try {
    const parsed = new URL(raw.trim());
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * Allows only "/" or "/s/<safe-session-id>" post-auth redirect targets.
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

/**
 * Blocks cross-site Sec-Fetch-Site headers and mismatched Origin headers.
 * Compares Origin only against request.url origin or explicitly configured APP_BASE_URL/BETTER_AUTH_URL origin
 * (never trusting spoofable x-forwarded-host headers).
 */
export function verifySameOriginRequest(request: Request): boolean {
  const secFetchSite = request.headers
    .get("sec-fetch-site")
    ?.trim()
    .toLowerCase();
  if (secFetchSite === "cross-site") {
    return false;
  }

  const originHeader = request.headers.get("origin")?.trim();
  if (!originHeader) {
    return true;
  }

  let originValue: string;
  try {
    const parsedOrigin = new URL(originHeader);
    if (
      parsedOrigin.origin === "null" ||
      (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:")
    ) {
      return false;
    }
    originValue = parsedOrigin.origin;
  } catch {
    return false;
  }

  try {
    if (originValue === new URL(request.url).origin) {
      return true;
    }
  } catch {
    return false;
  }

  const hasConfiguredBase = Boolean(
    process.env.APP_BASE_URL?.trim() || process.env.BETTER_AUTH_URL?.trim()
  );
  if (hasConfiguredBase) {
    try {
      if (originValue === new URL(getAppBaseUrl()).origin) {
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
}

export async function readJsonBodyWithLimit(
  request: Request,
  maxBytes: number
): Promise<
  { ok: true; data: unknown } | { ok: false; status: 400 | 413; error: string }
> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, error: "Request body too large" };
    }
  }

  let raw: string;
  if (request.body) {
    const reader = request.body.getReader();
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
            return { ok: false, status: 413, error: "Request body too large" };
          }
          chunks.push(value);
        }
      }
    } catch {
      return { ok: false, status: 400, error: "Failed to read request body" };
    }
    raw = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
  } else {
    raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > maxBytes) {
      return { ok: false, status: 413, error: "Request body too large" };
    }
  }

  if (!raw.trim()) {
    return { ok: false, status: 400, error: "Request body is required" };
  }

  try {
    return { ok: true, data: JSON.parse(raw) };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON body" };
  }
}
