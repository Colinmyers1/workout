import { eq } from "drizzle-orm";
import webpush from "web-push";
import type { PathFitDb } from "../db";
import { pushSubscriptions } from "../db/schema";
import { getNotifierMode } from "./env";
import { KEYCHAIN_SERVICES, readSecret } from "./keychain";
import { isSafeHttpUrl, sanitizeRedirectPath } from "./security";

export type NotificationEventType =
  | "morning_ready"
  | "nudge"
  | "evening_win"
  | "evening_ready"
  | "last_call"
  | "night_prep"
  | "sunday_review"
  | "garmin_reauth"
  | "garmin_key_expiry"
  | "system_error"
  | "test";

export interface ZeroPhiNotificationPayload {
  title: string;
  body: string;
  url: string;
}

export interface SendNotificationResult {
  sent: number;
  failed: number;
  pruned: number;
  skipped: boolean;
}

export interface SendNotificationOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_VAPID_SUBJECT = "mailto:owner@localhost";
const DEFAULT_PUSH_TIMEOUT_MS = 10_000;
const MAX_PUSH_ENDPOINT_LENGTH = 2048;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Strict allowlisted lock-screen-safe copy table (A-5, E-20).
 * Never include biometrics, HRV, sleep, weight, RHR, injuries, soreness, lifts,
 * session skills, titles, emails, or numeric metrics.
 */
const ZERO_PHI_COPY: Readonly<
  Record<NotificationEventType, { title: string; body: string }>
> = {
  morning_ready: {
    title: "PathFit",
    body: "Your morning session is ready.",
  },
  nudge: {
    title: "PathFit",
    body: "Quick reminder — today's session is waiting.",
  },
  evening_win: {
    title: "PathFit",
    body: "Today is banked. Check your log.",
  },
  evening_ready: {
    title: "PathFit",
    body: "Evening window open — tap when ready.",
  },
  last_call: {
    title: "PathFit",
    body: "Short reset available before the day closes.",
  },
  night_prep: {
    title: "PathFit",
    body: "Tomorrow's plan is ready to preview.",
  },
  sunday_review: {
    title: "PathFit",
    body: "Your weekly review is ready.",
  },
  garmin_reauth: {
    title: "PathFit",
    body: "Garmin sync needs attention.",
  },
  garmin_key_expiry: {
    title: "PathFit",
    body: "Garmin API key expires soon — rotate in Settings.",
  },
  system_error: {
    title: "PathFit",
    body: "Scheduled check encountered an issue.",
  },
  test: {
    title: "PathFit",
    body: "Notifications are active on this device.",
  },
};

function decodeBase64Url(raw: string): Buffer | null {
  if (!raw || !BASE64URL_RE.test(raw)) {
    return null;
  }
  try {
    const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
    const buf = Buffer.from(normalized, "base64");
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

function isValidVapidPublicKey(raw: string): boolean {
  const bytes = decodeBase64Url(raw);
  return bytes !== null && bytes.length === 65 && bytes[0] === 0x04;
}

function isValidVapidPrivateKey(raw: string): boolean {
  const bytes = decodeBase64Url(raw);
  return bytes !== null && bytes.length === 32;
}

function resolveVapidSubject(): string {
  const raw = process.env.VAPID_SUBJECT?.trim();
  if (!raw || CONTROL_CHAR_RE.test(raw)) {
    return DEFAULT_VAPID_SUBJECT;
  }
  if (raw.startsWith("mailto:") && raw.length > 8 && raw.includes("@")) {
    return raw;
  }
  if (raw.startsWith("https://") && isSafeHttpUrl(raw)) {
    return raw;
  }
  return DEFAULT_VAPID_SUBJECT;
}

function readVapidCredentials(): {
  subject: string;
  publicKey: string;
  privateKey: string;
} | null {
  const publicKey = readSecret({
    envVar: "VAPID_PUBLIC_KEY",
    keychainService: KEYCHAIN_SERVICES.vapidPublic,
  });
  const privateKey = readSecret({
    envVar: "VAPID_PRIVATE_KEY",
    keychainService: KEYCHAIN_SERVICES.vapidPrivate,
  });

  if (
    !publicKey ||
    !privateKey ||
    !isValidVapidPublicKey(publicKey) ||
    !isValidVapidPrivateKey(privateKey)
  ) {
    return null;
  }

  return {
    subject: resolveVapidSubject(),
    publicKey,
    privateKey,
  };
}

/**
 * Validates that a Web Push subscription endpoint is strictly HTTPS,
 * free of control characters/userinfo, bounded in length, and not link-local/metadata.
 */
export function isValidHttpsPushEndpoint(raw: string): boolean {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_PUSH_ENDPOINT_LENGTH ||
    CONTROL_CHAR_RE.test(raw) ||
    /\s/.test(raw)
  ) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") {
      return false;
    }
    return isSafeHttpUrl(raw);
  } catch {
    return false;
  }
}

export function isWebPushConfigured(): boolean {
  return readVapidCredentials() !== null;
}

export function getWebPushPublicKey(): string | null {
  return readVapidCredentials()?.publicKey ?? null;
}

export function buildZeroPhiNotification(
  event: NotificationEventType,
  targetPath?: string
): ZeroPhiNotificationPayload {
  const copy = Object.hasOwn(ZERO_PHI_COPY, event)
    ? ZERO_PHI_COPY[event]
    : ZERO_PHI_COPY.system_error;

  return {
    title: copy.title,
    body: copy.body,
    url: sanitizeRedirectPath(targetPath),
  };
}

function logSanitizedPushError(reason: string): void {
  const safeReason = reason.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  console.warn(`[pathfit] webpush delivery failed (${safeReason || "Error"})`);
}

function normalizeRequestHeaders(
  rawHeaders: Record<string, string | number>
): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    // Let fetch compute exact Content-Length from the encrypted Uint8Array body.
    if (key.toLowerCase() === "content-length") {
      continue;
    }
    normalized[key] = String(value);
  }
  return normalized;
}

/**
 * Sends a zero-PHI RFC 8291 (aes128gcm) encrypted Web Push notification to all
 * stored HTTPS subscriptions. Prunes 404/410 expired subscriptions, enforces
 * redirect: "error" + hard timeout, and never logs endpoints, secrets, or PHI.
 */
export async function sendZeroPhiNotification(
  db: PathFitDb,
  event: NotificationEventType,
  targetPath?: string,
  options?: SendNotificationOptions
): Promise<SendNotificationResult> {
  if (getNotifierMode() !== "webpush") {
    return { sent: 0, failed: 0, pruned: 0, skipped: true };
  }

  const vapidDetails = readVapidCredentials();
  if (!vapidDetails) {
    return { sent: 0, failed: 0, pruned: 0, skipped: true };
  }

  const subscriptions = db.select().from(pushSubscriptions).all();
  if (subscriptions.length === 0) {
    return { sent: 0, failed: 0, pruned: 0, skipped: false };
  }

  const payload = buildZeroPhiNotification(event, targetPath);
  const payloadJson = JSON.stringify({
    title: payload.title,
    body: payload.body,
    url: payload.url,
    tag: event,
  });

  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS;
  const urgency =
    event === "system_error" || event === "garmin_reauth" ? "high" : "normal";

  let sent = 0;
  let failed = 0;
  let pruned = 0;

  for (const sub of subscriptions) {
    if (!isValidHttpsPushEndpoint(sub.endpoint)) {
      failed += 1;
      logSanitizedPushError("invalid_endpoint");
      continue;
    }

    let requestDetails: webpush.RequestDetails;
    try {
      requestDetails = webpush.generateRequestDetails(
        {
          endpoint: sub.endpoint,
          keys: {
            p256dh: sub.p256dh,
            auth: sub.auth,
          },
        },
        payloadJson,
        {
          vapidDetails,
          contentEncoding: "aes128gcm",
          TTL: 3600,
          urgency,
        }
      );
    } catch (err) {
      failed += 1;
      logSanitizedPushError(err instanceof Error ? err.name : "encrypt_error");
      continue;
    }

    try {
      const response = await fetchImpl(requestDetails.endpoint, {
        method: requestDetails.method,
        headers: normalizeRequestHeaders(
          requestDetails.headers as Record<string, string | number>
        ),
        body: requestDetails.body
          ? new Uint8Array(requestDetails.body)
          : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });

      await response.body?.cancel().catch(() => undefined);

      if (response.status === 404 || response.status === 410) {
        db.delete(pushSubscriptions)
          .where(eq(pushSubscriptions.id, sub.id))
          .run();
        pruned += 1;
      } else if (response.ok) {
        db.update(pushSubscriptions)
          .set({ lastSuccessAt: new Date() })
          .where(eq(pushSubscriptions.id, sub.id))
          .run();
        sent += 1;
      } else {
        failed += 1;
        logSanitizedPushError(`http_${response.status}`);
      }
    } catch (err) {
      failed += 1;
      logSanitizedPushError(err instanceof Error ? err.name : "network_error");
    }
  }

  return { sent, failed, pruned, skipped: false };
}
