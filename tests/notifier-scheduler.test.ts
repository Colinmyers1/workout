import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { NextRequest } from "next/server";
import webpush from "web-push";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  initDatabaseSchema,
  setDbOverrideForTests,
  type PathFitDb,
} from "../db";
import * as schema from "../db/schema";
import { seedDatabase } from "../db/seed";

vi.mock("@/lib/server-auth", () => import("../apps/web/src/lib/server-auth"));

import {
  buildZeroPhiNotification,
  isValidHttpsPushEndpoint,
  isWebPushConfigured,
  getWebPushPublicKey,
  sendZeroPhiNotification,
  type NotificationEventType,
} from "../lib/notifier";
import { GET as vapidKeyGet } from "../apps/web/src/app/api/push/vapid-key/route";
import { POST as subscribePost } from "../apps/web/src/app/api/push/subscribe/route";
import { POST as unsubscribePost } from "../apps/web/src/app/api/push/unsubscribe/route";
import { POST as testPushPost } from "../apps/web/src/app/api/push/test/route";
import {
  getDueSchedulesForClock,
  getLocalClockParts,
  runPathfitTick,
  sanitizeErrorCode,
} from "../scripts/pathfit-tick";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const OWNER_EMAIL = "owner@example.com";
const TEST_BASE = "http://127.0.0.1:3000";

const ALL_EVENTS: NotificationEventType[] = [
  "morning_ready",
  "nudge",
  "evening_win",
  "evening_ready",
  "last_call",
  "night_prep",
  "sunday_review",
  "garmin_reauth",
  "garmin_key_expiry",
  "system_error",
  "test",
];

const PHI_CANARIES = [
  "sleep",
  "hrv",
  "weight",
  "vo2",
  "rhr",
  "resting",
  "injury",
  "injured",
  "pain",
  "sore",
  "soreness",
  "tight",
  "lift",
  "squat",
  "push-up",
  "calories",
  "@",
];

const ENV_KEYS = [
  "NODE_ENV",
  "APP_BASE_URL",
  "PATHFIT_OWNER_EMAIL",
  "PATHFIT_NOTIFIER",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
  "PATHFIT_TZ",
  "GARMIN_KEY_EXPIRES_AT",
  "GARMIN_PERSONAL_API_KEY",
  "GARMIN_API_BASE_URL",
  "YOUTUBE_API_KEY",
  "YOUTUBE_API_BASE_URL",
  "PATHFIT_DB_PATH",
] as const;

function snapshotEnv(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    snap[key] = process.env[key];
  }
  return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const [key, val] of Object.entries(snap)) {
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
}

async function makeTestDb(): Promise<{ db: PathFitDb; sqlite: Database.Database }> {
  const sqlite = new Database(":memory:");
  initDatabaseSchema(sqlite);
  const db = drizzle(sqlite, { schema });
  await seedDatabase(db);
  return { db, sqlite };
}

function makeReceiverSubscription(endpoint: string) {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    endpoint,
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: auth.toString("base64url"),
    ecdh,
    authBytes: auth,
  };
}

/**
 * Genuine RFC 8291 (aes128gcm) decryption using Node built-in crypto
 * to prove web-push payloads are truly end-to-end encrypted and readable.
 */
function decryptAes128GcmPayload(
  ciphertext: Buffer,
  receiverEcdh: crypto.ECDH,
  authSecret: Buffer
): string {
  const salt = ciphertext.subarray(0, 16);
  const recordSize = ciphertext.readUInt32BE(16);
  expect(recordSize).toBeGreaterThanOrEqual(18);
  const keyIdLen = ciphertext.readUInt8(20);
  const serverPublicKey = ciphertext.subarray(21, 21 + keyIdLen);
  const encryptedBody = ciphertext.subarray(21 + keyIdLen);

  const sharedSecret = receiverEcdh.computeSecret(serverPublicKey);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0"),
    receiverEcdh.getPublicKey(),
    serverPublicKey,
  ]);
  const ikm = Buffer.from(
    crypto.hkdfSync("sha256", sharedSecret, authSecret, keyInfo, 32)
  );
  const cek = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: aes128gcm\0"),
      16
    )
  );
  const nonce = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: nonce\0"),
      12
    )
  );

  const authTag = encryptedBody.subarray(encryptedBody.length - 16);
  const data = encryptedBody.subarray(0, encryptedBody.length - 16);
  const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);

  // Strip trailing zero padding up to RFC 8188 delimiter 0x02.
  let end = decrypted.length - 1;
  while (end >= 0 && decrypted[end] === 0) {
    end -= 1;
  }
  expect(decrypted[end]).toBe(0x02);
  return decrypted.subarray(0, end).toString("utf8");
}

function ownerHeaders(extra?: Record<string, string>): Headers {
  return new Headers({
    host: "127.0.0.1:3000",
    origin: TEST_BASE,
    "tailscale-user-login": OWNER_EMAIL,
    "content-type": "application/json",
    ...extra,
  });
}

function makeFakeJwt(): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 86_400;
  const payload = Buffer.from(JSON.stringify({ exp })).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("lib/notifier.ts zero-PHI copy, RFC 8291 encryption & pruning", () => {
  let savedEnv: Record<string, string | undefined>;
  let db: PathFitDb;
  let sqlite: Database.Database;

  beforeEach(async () => {
    savedEnv = snapshotEnv();
    const created = await makeTestDb();
    db = created.db;
    sqlite = created.sqlite;
    setDbOverrideForTests(db, sqlite);
  });

  afterEach(() => {
    setDbOverrideForTests(null, null);
    sqlite.close();
    restoreEnv(savedEnv);
    vi.restoreAllMocks();
  });

  it("enforces generic zero-PHI copy and safe redirect paths across every event type", () => {
    for (const event of ALL_EVENTS) {
      const payload = buildZeroPhiNotification(event, "/s/sess-abc12345");
      expect(payload.title).toBe("PathFit");
      expect(payload.body.length).toBeGreaterThan(5);
      expect(payload.body).not.toMatch(/\d/);
      const lower = `${payload.title} ${payload.body}`.toLowerCase();
      for (const canary of PHI_CANARIES) {
        expect(lower).not.toContain(canary);
      }
      expect(payload.url).toBe("/s/sess-abc12345");
    }

    expect(buildZeroPhiNotification("morning_ready", "//evil.com").url).toBe("/");
    expect(buildZeroPhiNotification("morning_ready", "/\\evil.com").url).toBe("/");
    expect(buildZeroPhiNotification("morning_ready", "/api/dashboard").url).toBe("/");
    expect(buildZeroPhiNotification("morning_ready", "/%2f%2fevil.com").url).toBe("/");
    expect(buildZeroPhiNotification("morning_ready", "https://evil.com/x").url).toBe("/");
    expect(buildZeroPhiNotification("morning_ready").url).toBe("/");

    // Runtime unexpected event falls back to generic system_error copy.
    const fallback = buildZeroPhiNotification(
      "unexpected_event" as NotificationEventType,
      "/"
    );
    expect(fallback.body).toBe("Scheduled check encountered an issue.");
  });

  it("rejects non-HTTPS, userinfo, metadata, and malformed push endpoints", () => {
    expect(isValidHttpsPushEndpoint("https://push.example.com/sub/abc")).toBe(true);
    expect(isValidHttpsPushEndpoint("https://127.0.0.1:8443/sub")).toBe(true);
    expect(isValidHttpsPushEndpoint("http://push.example.com/sub/abc")).toBe(false);
    expect(isValidHttpsPushEndpoint("http://127.0.0.1:8080/sub")).toBe(false);
    expect(isValidHttpsPushEndpoint("https://user:pass@push.example.com/sub")).toBe(false);
    expect(isValidHttpsPushEndpoint("https://169.254.169.254/latest")).toBe(false);
    expect(isValidHttpsPushEndpoint("https://metadata.google.internal/x")).toBe(false);
    expect(isValidHttpsPushEndpoint("https://push.example.com/bad path")).toBe(false);
    expect(isValidHttpsPushEndpoint(`https://push.example.com/${"a".repeat(2048)}`)).toBe(false);
  });

  it("skips cleanly when PATHFIT_NOTIFIER=none or VAPID keys are missing/invalid", async () => {
    const fetchSpy = vi.fn();
    process.env.PATHFIT_NOTIFIER = "none";
    const rNone = await sendZeroPhiNotification(db, "morning_ready", "/", {
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(rNone).toEqual({ sent: 0, failed: 0, pruned: 0, skipped: true });
    expect(fetchSpy).not.toHaveBeenCalled();

    process.env.PATHFIT_NOTIFIER = "webpush";
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    expect(isWebPushConfigured()).toBe(false);
    expect(getWebPushPublicKey()).toBeNull();
    const rMissing = await sendZeroPhiNotification(db, "morning_ready", "/", {
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(rMissing).toEqual({ sent: 0, failed: 0, pruned: 0, skipped: true });

    process.env.VAPID_PUBLIC_KEY = "not-a-valid-key";
    process.env.VAPID_PRIVATE_KEY = "also-invalid";
    expect(isWebPushConfigured()).toBe(false);
    expect(getWebPushPublicKey()).toBeNull();
    const rInvalid = await sendZeroPhiNotification(db, "test", "/", {
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(rInvalid).toEqual({ sent: 0, failed: 0, pruned: 0, skipped: true });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("delivers genuine RFC 8291 encrypted aes128gcm push payloads and prunes 404/410 rows", async () => {
    const vapid = webpush.generateVAPIDKeys();
    process.env.PATHFIT_NOTIFIER = "webpush";
    process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
    process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
    process.env.VAPID_SUBJECT = "mailto:owner@example.com";

    expect(isWebPushConfigured()).toBe(true);
    expect(getWebPushPublicKey()).toBe(vapid.publicKey);

    const active = makeReceiverSubscription("https://push.example.test/active");
    const gone = makeReceiverSubscription("https://push.example.test/gone");
    const missing = makeReceiverSubscription("https://push.example.test/missing");
    const failing = makeReceiverSubscription("https://push.example.test/fail");

    db.insert(schema.pushSubscriptions)
      .values([
        { id: "sub-active", endpoint: active.endpoint, p256dh: active.p256dh, auth: active.auth },
        { id: "sub-gone", endpoint: gone.endpoint, p256dh: gone.p256dh, auth: gone.auth },
        { id: "sub-missing", endpoint: missing.endpoint, p256dh: missing.p256dh, auth: missing.auth },
        { id: "sub-fail", endpoint: failing.endpoint, p256dh: failing.p256dh, auth: failing.auth },
      ])
      .run();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const seen: Array<{ url: string; init: RequestInit }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      seen.push({ url, init: init ?? {} });
      if (url === active.endpoint) {
        return new Response("", { status: 201 });
      }
      if (url === gone.endpoint) {
        return new Response("", { status: 410 });
      }
      if (url === missing.endpoint) {
        return new Response("", { status: 404 });
      }
      return new Response("secret upstream error body", { status: 500 });
    };

    const result = await sendZeroPhiNotification(
      db,
      "morning_ready",
      "/s/sess-abc12345",
      { fetchImpl: mockFetch }
    );
    expect(result).toEqual({ sent: 1, failed: 1, pruned: 2, skipped: false });

    const activeReq = seen.find((r) => r.url === active.endpoint);
    expect(activeReq).toBeDefined();
    expect(activeReq?.init.redirect).toBe("error");
    expect(activeReq?.init.method).toBe("POST");
    const headers = activeReq?.init.headers as Record<string, string>;
    expect(headers["Content-Encoding"]).toBe("aes128gcm");
    expect(headers["Content-Type"]).toBe("application/octet-stream");
    expect(headers.Authorization).toMatch(/^vapid t=/);

    const rawBody = Buffer.from(activeReq?.init.body as Uint8Array);
    expect(rawBody.toString("utf8")).not.toContain("PathFit");
    expect(rawBody.toString("utf8")).not.toContain("morning session");

    const decryptedJson = decryptAes128GcmPayload(
      rawBody,
      active.ecdh,
      active.authBytes
    );
    expect(JSON.parse(decryptedJson)).toEqual({
      title: "PathFit",
      body: "Your morning session is ready.",
      url: "/s/sess-abc12345",
      tag: "morning_ready",
    });

    const remainingIds = db
      .select({
        id: schema.pushSubscriptions.id,
        lastSuccessAt: schema.pushSubscriptions.lastSuccessAt,
      })
      .from(schema.pushSubscriptions)
      .all();
    expect(remainingIds.map((r) => r.id).sort()).toEqual(["sub-active", "sub-fail"]);
    expect(remainingIds.find((r) => r.id === "sub-active")?.lastSuccessAt).toBeInstanceOf(Date);

    // Warn log must never leak endpoints, keys, or response body.
    const warnText = warnSpy.mock.calls.flat().join(" ");
    expect(warnText).toContain("http_500");
    expect(warnText).not.toContain("push.example.test");
    expect(warnText).not.toContain("secret upstream error body");
    expect(warnText).not.toContain(vapid.privateKey);
  });
});

describe("/api/push/* routes auth, CSRF, validation & lifecycle", () => {
  let savedEnv: Record<string, string | undefined>;
  let db: PathFitDb;
  let sqlite: Database.Database;

  beforeEach(async () => {
    savedEnv = snapshotEnv();
    (process.env as Record<string, string>).NODE_ENV = "test";
    process.env.PATHFIT_OWNER_EMAIL = OWNER_EMAIL;
    process.env.APP_BASE_URL = TEST_BASE;
    const vapid = webpush.generateVAPIDKeys();
    process.env.PATHFIT_NOTIFIER = "webpush";
    process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
    process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
    const created = await makeTestDb();
    db = created.db;
    sqlite = created.sqlite;
    setDbOverrideForTests(db, sqlite);
  });

  afterEach(() => {
    setDbOverrideForTests(null, null);
    sqlite.close();
    restoreEnv(savedEnv);
  });

  it("enforces owner auth, CSRF, 415, 413, and HTTPS-only validation across all 4 push routes", async () => {
    // GET vapid-key auth checks
    expect(
      (await vapidKeyGet(new NextRequest(`${TEST_BASE}/api/push/vapid-key`))).status
    ).toBe(401);
    expect(
      (
        await vapidKeyGet(
          new NextRequest(`${TEST_BASE}/api/push/vapid-key`, {
            headers: {
              host: "127.0.0.1:3000",
              "tailscale-user-login": "intruder@example.com",
            },
          })
        )
      ).status
    ).toBe(403);

    const statusRes = await vapidKeyGet(
      new NextRequest(`${TEST_BASE}/api/push/vapid-key`, {
        headers: ownerHeaders(),
      })
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get("cache-control")).toContain("no-store");
    const initialStatus = await statusRes.json();
    expect(initialStatus.enabled).toBe(true);
    expect(initialStatus.configured).toBe(true);
    expect(initialStatus.publicKey).toBe(process.env.VAPID_PUBLIC_KEY);
    expect(initialStatus.subscribedCount).toBe(0);

    // CSRF cross-site blocked
    expect(
      (
        await subscribePost(
          new NextRequest(`${TEST_BASE}/api/push/subscribe`, {
            method: "POST",
            headers: ownerHeaders({ "sec-fetch-site": "cross-site" }),
            body: JSON.stringify({
              endpoint: "https://push.example.test/1",
              keys: { p256dh: "B".repeat(20), auth: "A".repeat(16) },
            }),
          })
        )
      ).status
    ).toBe(403);

    // 415 non-JSON
    expect(
      (
        await subscribePost(
          new NextRequest(`${TEST_BASE}/api/push/subscribe`, {
            method: "POST",
            headers: ownerHeaders({ "content-type": "text/plain" }),
            body: "hello",
          })
        )
      ).status
    ).toBe(415);

    // 400 http:// rejected
    expect(
      (
        await subscribePost(
          new NextRequest(`${TEST_BASE}/api/push/subscribe`, {
            method: "POST",
            headers: ownerHeaders(),
            body: JSON.stringify({
              endpoint: "http://push.example.test/insecure",
              keys: { p256dh: "B".repeat(20), auth: "A".repeat(16) },
            }),
          })
        )
      ).status
    ).toBe(400);

    // 413 oversized >4 KB
    expect(
      (
        await subscribePost(
          new NextRequest(`${TEST_BASE}/api/push/subscribe`, {
            method: "POST",
            headers: ownerHeaders(),
            body: JSON.stringify({
              endpoint: "https://push.example.test/big",
              keys: { p256dh: "B".repeat(5000), auth: "A".repeat(16) },
            }),
          })
        )
      ).status
    ).toBe(413);

    // Subscribe + upsert idempotency
    const sub1 = makeReceiverSubscription("https://push.example.test/device-1");
    const subRes1 = await subscribePost(
      new NextRequest(`${TEST_BASE}/api/push/subscribe`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          endpoint: sub1.endpoint,
          keys: { p256dh: sub1.p256dh, auth: sub1.auth },
        }),
      })
    );
    expect(subRes1.status).toBe(200);
    const subJson1 = await subRes1.json();
    expect(subJson1.ok).toBe(true);
    expect(subJson1.id).toMatch(/^push-/);

    const subRes2 = await subscribePost(
      new NextRequest(`${TEST_BASE}/api/push/subscribe`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          endpoint: sub1.endpoint,
          keys: { p256dh: sub1.p256dh, auth: sub1.auth },
        }),
      })
    );
    const subJson2 = await subRes2.json();
    expect(subJson2.id).toBe(subJson1.id);

    const afterSubStatus = await (
      await vapidKeyGet(
        new NextRequest(`${TEST_BASE}/api/push/vapid-key`, {
          headers: ownerHeaders(),
        })
      )
    ).json();
    expect(afterSubStatus.subscribedCount).toBe(1);

    // Test push route allows empty body and rejects non-JSON body
    expect(
      (
        await testPushPost(
          new NextRequest(`${TEST_BASE}/api/push/test`, {
            method: "POST",
            headers: ownerHeaders({ "content-type": "text/plain" }),
            body: "oops",
          })
        )
      ).status
    ).toBe(415);

    const emptyHeaders = ownerHeaders();
    emptyHeaders.delete("content-type");
    // Delete subscription before calling /test without network mock, or switch notifier=none
    process.env.PATHFIT_NOTIFIER = "none";
    const testRes = await testPushPost(
      new NextRequest(`${TEST_BASE}/api/push/test`, {
        method: "POST",
        headers: emptyHeaders,
      })
    );
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toEqual({
      sent: 0,
      failed: 0,
      pruned: 0,
      skipped: true,
    });

    // Unsubscribe removes row cleanly
    const unsubRes = await unsubscribePost(
      new NextRequest(`${TEST_BASE}/api/push/unsubscribe`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({ endpoint: sub1.endpoint }),
      })
    );
    expect(unsubRes.status).toBe(200);
    expect(await unsubRes.json()).toEqual({ ok: true });

    const finalCount = db.select().from(schema.pushSubscriptions).all().length;
    expect(finalCount).toBe(0);
  });
});

describe("PWA push-only sw.js, manifest.webmanifest, icons & generate-vapid CLI", () => {
  it("keeps sw.js strictly push-only with zero fetch listeners or CacheStorage usage", () => {
    const swPath = path.join(REPO_ROOT, "apps/web/public/sw.js");
    const swCode = fs.readFileSync(swPath, "utf8");
    expect(swCode).not.toMatch(/\bfetch\b/i);
    expect(swCode).not.toMatch(/\bcaches\b/i);
    expect(swCode).not.toContain("CacheStorage");
    expect(swCode).toContain('"push"');
    expect(swCode).toContain('"notificationclick"');
    // Valid JS syntax
    expect(() => new Function(swCode)).not.toThrow();

    // Execute push handler in a lightweight sandbox to confirm safe URL/JSON handling.
    const listeners = new Map<string, (event: unknown) => void>();
    const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
    const fakeSelf = {
      location: { origin: "https://node-01.example.ts.net" },
      skipWaiting: () => undefined,
      clients: {
        claim: async () => undefined,
        matchAll: async () => [],
        openWindow: async () => undefined,
      },
      registration: {
        showNotification: async (title: string, options: Record<string, unknown>) => {
          shown.push({ title, options });
        },
      },
      addEventListener: (type: string, cb: (event: unknown) => void) => {
        listeners.set(type, cb);
      },
    };
    const runner = new Function("self", swCode);
    runner(fakeSelf);

    const pushHandler = listeners.get("push");
    expect(pushHandler).toBeDefined();
    pushHandler?.({
      data: {
        json: () => ({
          title: "PathFit",
          body: "Your morning session is ready.",
          url: "//evil.example/phish",
          tag: "morning_ready",
        }),
      },
      waitUntil: (p: Promise<unknown>) => void p,
    });
    expect(shown[0]?.title).toBe("PathFit");
    expect((shown[0]?.options.data as { url: string }).url).toBe("/");
  });

  it("ships valid manifest.webmanifest and PNG icons with exact magic bytes & dimensions", () => {
    const manifestPath = path.join(REPO_ROOT, "apps/web/public/manifest.webmanifest");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      start_url: string;
      display: string;
      icons: Array<{ src: string; sizes: string; type: string }>;
    };
    expect(manifest.start_url).toBe("/");
    expect(manifest.display).toBe("standalone");
    expect(manifest.icons.some((i) => i.src === "/icon-192.png" && i.sizes === "192x192")).toBe(true);
    expect(manifest.icons.some((i) => i.src === "/icon-512.png" && i.sizes === "512x512")).toBe(true);

    const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    for (const [filename, expected] of [
      ["icon-192.png", 192],
      ["icon-512.png", 512],
      ["apple-touch-icon.png", 180],
    ] as const) {
      const buf = fs.readFileSync(path.join(REPO_ROOT, "apps/web/public", filename));
      expect(buf.subarray(0, 8).equals(pngSig)).toBe(true);
      expect(buf.subarray(12, 16).toString("ascii")).toBe("IHDR");
      expect(buf.readUInt32BE(16)).toBe(expected);
      expect(buf.readUInt32BE(20)).toBe(expected);
    }
  });

  it("runs scripts/generate-vapid.ts producing valid P-256 keys and secret-free Keychain commands", () => {
    const tsxBin = path.join(REPO_ROOT, "node_modules/.bin/tsx");
    const jsonOut = execFileSync(tsxBin, ["scripts/generate-vapid.ts", "--json"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 10_000,
    });
    const parsed = JSON.parse(jsonOut) as {
      publicKey: string;
      privateKey: string;
      keychainCommands: string[];
    };
    const pubBytes = Buffer.from(parsed.publicKey, "base64url");
    const privBytes = Buffer.from(parsed.privateKey, "base64url");
    expect(pubBytes.length).toBe(65);
    expect(pubBytes[0]).toBe(0x04);
    expect(privBytes.length).toBe(32);

    for (const cmd of parsed.keychainCommands) {
      expect(cmd).toContain("-w");
      expect(cmd).not.toContain(parsed.publicKey);
      expect(cmd).not.toContain(parsed.privateKey);
    }

    const humanOut = execFileSync(tsxBin, ["scripts/generate-vapid.ts"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(humanOut).toContain("pathfit-vapid-public");
    expect(humanOut).toContain("pathfit-vapid-private");
    expect(humanOut).toContain("owner@example.com");
  });
});

describe("scripts/pathfit-tick.ts DST-aware windows, idempotency & resilience", () => {
  let savedEnv: Record<string, string | undefined>;
  let db: PathFitDb;
  let sqlite: Database.Database;
  let sentEvents: Array<{ body: string; url: string; tag: string }>;
  let receiver: ReturnType<typeof makeReceiverSubscription>;
  let pushFetch: typeof fetch;

  beforeEach(async () => {
    savedEnv = snapshotEnv();
    process.env.PATHFIT_TZ = "America/New_York";
    const vapid = webpush.generateVAPIDKeys();
    process.env.PATHFIT_NOTIFIER = "webpush";
    process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
    process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
    delete process.env.GARMIN_KEY_EXPIRES_AT;
    delete process.env.GARMIN_PERSONAL_API_KEY;
    delete process.env.YOUTUBE_API_KEY;

    const created = await makeTestDb();
    db = created.db;
    sqlite = created.sqlite;
    sentEvents = [];
    receiver = makeReceiverSubscription("https://push.example.test/tick-device");
    db.insert(schema.pushSubscriptions)
      .values({
        id: "sub-tick",
        endpoint: receiver.endpoint,
        p256dh: receiver.p256dh,
        auth: receiver.auth,
      })
      .run();

    pushFetch = async (_input, init) => {
      const raw = Buffer.from(init?.body as Uint8Array);
      const decrypted = JSON.parse(
        decryptAes128GcmPayload(raw, receiver.ecdh, receiver.authBytes)
      ) as { title: string; body: string; url: string; tag: string };
      sentEvents.push({
        body: decrypted.body,
        url: decrypted.url,
        tag: decrypted.tag,
      });
      return new Response("", { status: 201 });
    };
  });

  afterEach(() => {
    sqlite.close();
    restoreEnv(savedEnv);
    vi.restoreAllMocks();
  });

  it("evaluates DST spring-forward and fall-back wall-clock windows accurately", () => {
    // 2026-03-08 spring-forward: 02:00 EST -> 03:00 EDT
    const beforeEdt = getLocalClockParts(
      new Date("2026-03-08T09:45:00Z"),
      "America/New_York"
    );
    expect(beforeEdt.localDate).toBe("2026-03-08");
    expect(beforeEdt.hour).toBe(5);
    expect(beforeEdt.minute).toBe(45);
    expect(getDueSchedulesForClock(beforeEdt)).not.toContain("morning_dispatch");

    const springMorning = getLocalClockParts(
      new Date("2026-03-08T10:45:00Z"),
      "America/New_York"
    );
    expect(springMorning.hour).toBe(6);
    expect(springMorning.minute).toBe(45);
    expect(getDueSchedulesForClock(springMorning)).toContain("morning_dispatch");

    // 2026-11-01 fall-back: 02:00 EDT -> 01:00 EST
    const fallBefore = getLocalClockParts(
      new Date("2026-11-01T10:45:00Z"),
      "America/New_York"
    );
    expect(fallBefore.hour).toBe(5);
    expect(getDueSchedulesForClock(fallBefore)).not.toContain("morning_dispatch");

    const fallMorning = getLocalClockParts(
      new Date("2026-11-01T11:45:00Z"),
      "America/New_York"
    );
    expect(fallMorning.localDate).toBe("2026-11-01");
    expect(fallMorning.hour).toBe(6);
    expect(fallMorning.minute).toBe(45);
    expect(getDueSchedulesForClock(fallMorning)).toContain("morning_dispatch");
  });

  it("runs morning_dispatch once idempotently with zero-PHI push and skips rest days", async () => {
    const now = new Date("2026-11-01T11:45:00Z"); // 06:45 EST
    // Seed concerning biometrics to confirm ZERO PHI leaks into push copy.
    db.update(schema.appState)
      .set({
        lastOvernightSleepHours: 4.9,
        lastOvernightHrv: 32,
        baselineHrv: 48,
        athleteProfileJson: { injuriesOrNotes: "left knee pain" },
      })
      .where(eq(schema.appState.id, 1))
      .run();

    const first = await runPathfitTick(db, {
      now,
      notifierOptions: { fetchImpl: pushFetch },
    });
    const morningOutcome = first.results.find(
      (r) => r.scheduleId === "morning_dispatch"
    );
    expect(morningOutcome?.status).toBe("completed");
    expect(morningOutcome?.sessionId).toMatch(/^sess-/);
    expect(morningOutcome?.notified).toBe(true);
    expect(sentEvents).toHaveLength(1);
    expect(sentEvents[0]?.body).toBe("Your morning session is ready.");
    expect(sentEvents[0]?.body).not.toMatch(/4\.9|32|knee|sleep|hrv/i);

    // Duplicate tick on fall-back morning is idempotent (no duplicate session or push).
    const second = await runPathfitTick(db, {
      now: new Date("2026-11-01T11:50:00Z"),
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(
      second.results.find((r) => r.scheduleId === "morning_dispatch")?.status
    ).toBe("already_handled");
    expect(db.select().from(schema.workoutSessions).all()).toHaveLength(1);
    expect(sentEvents).toHaveLength(1);

    // Rest day suppresses morning_dispatch completely (0 push, 0 session).
    const restDay = new Date("2026-11-02T11:45:00Z");
    db.update(schema.appState)
      .set({ restDayDate: "2026-11-02" })
      .where(eq(schema.appState.id, 1))
      .run();
    const restRes = await runPathfitTick(db, {
      now: restDay,
      slot: "morning_dispatch",
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(restRes.results[0]?.status).toBe("skipped");
    expect(sentEvents).toHaveLength(1);
    expect(db.select().from(schema.workoutSessions).all()).toHaveLength(1);
  });

  it("excludes videos belonging to disabled youtube_channels during morning_dispatch", async () => {
    // Disable every seeded channel and add a case/whitespace-varied disabled channel.
    const seededChannels = db.select().from(schema.youtubeChannels).all();
    for (const ch of seededChannels) {
      db.update(schema.youtubeChannels)
        .set({ enabled: false })
        .where(eq(schema.youtubeChannels.id, ch.id))
        .run();
    }

    db.insert(schema.youtubeChannels)
      .values([
        {
          id: "ch-tick-disabled-mixed",
          channelId: "UCtickdisabled000000001",
          channelName: "  Disabled Tick Creator  ",
          defaultBucket: "strength",
          enabled: false,
        },
        {
          id: "ch-tick-enabled-only",
          channelId: "UCtickenabled0000000001",
          channelName: "Enabled Tick Creator",
          defaultBucket: "strength",
          enabled: true,
        },
      ])
      .run();

    db.insert(schema.videos)
      .values([
        {
          id: "vid-tick-dis-wu",
          youtubeId: "tickDisWu01",
          channelName: "disabled tick creator",
          title: "Disabled Warmup",
          bucket: "warmup",
          difficultyTier: 1,
          durationSec: 300,
        },
        {
          id: "vid-tick-dis-main",
          youtubeId: "tickDisMn01",
          channelName: "disabled tick creator",
          title: "Disabled Main Strength",
          bucket: "strength",
          difficultyTier: 1,
          durationSec: 1500,
        },
        {
          id: "vid-tick-dis-cd",
          youtubeId: "tickDisCd01",
          channelName: "disabled tick creator",
          title: "Disabled Cooldown",
          bucket: "cooldown",
          difficultyTier: 1,
          durationSec: 300,
        },
        {
          id: "vid-tick-en-wu",
          youtubeId: "tickEnWu001",
          channelName: "Enabled Tick Creator",
          title: "Enabled Warmup",
          bucket: "warmup",
          difficultyTier: 1,
          durationSec: 300,
        },
        {
          id: "vid-tick-en-main",
          youtubeId: "tickEnMn001",
          channelName: "Enabled Tick Creator",
          title: "Enabled Main Strength",
          bucket: "strength",
          difficultyTier: 1,
          durationSec: 1500,
        },
        {
          id: "vid-tick-en-cd",
          youtubeId: "tickEnCd001",
          channelName: "Enabled Tick Creator",
          title: "Enabled Cooldown",
          bucket: "cooldown",
          difficultyTier: 1,
          durationSec: 300,
        },
      ])
      .run();

    db.update(schema.appState)
      .set({ rampModeEnabled: false })
      .where(eq(schema.appState.id, 1))
      .run();

    const tickRes = await runPathfitTick(db, {
      now: new Date("2026-11-01T11:45:00Z"),
      slot: "morning_dispatch",
      notifierOptions: { fetchImpl: pushFetch },
    });

    const morningOutcome = tickRes.results[0];
    expect(morningOutcome?.status).toBe("completed");
    expect(morningOutcome?.sessionId).toMatch(/^sess-/);

    const createdSession = db
      .select()
      .from(schema.workoutSessions)
      .where(eq(schema.workoutSessions.id, morningOutcome!.sessionId!))
      .get();
    expect(createdSession?.warmupVideoId).toBe("vid-tick-en-wu");
    expect(createdSession?.mainVideoIdsJson).toEqual(["vid-tick-en-main"]);
    expect(createdSession?.cooldownVideoId).toBe("vid-tick-en-cd");
  });

  it("enforces A-14 on five_min_nudge (requires todaySession.scheduledDate === todayEt)", async () => {
    const today = new Date("2026-06-10T11:05:00Z"); // 07:05 EDT

    // Yesterday's session must NOT trigger today's 5-min nudge.
    db.insert(schema.workoutSessions)
      .values({
        id: "sess-yesterday",
        scheduledDate: "2026-06-09",
        slot: "morning",
        skillUsed: "streak-saver",
        mainVideoIdsJson: [],
        status: "pending",
      })
      .run();

    const skippedRes = await runPathfitTick(db, {
      now: today,
      slot: "five_min_nudge",
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(skippedRes.results[0]?.status).toBe("skipped");
    expect(sentEvents).toHaveLength(0);

    // Reset schedule_runs row for next scenario on a new date.
    const nextDay = new Date("2026-06-11T11:05:00Z");
    db.insert(schema.workoutSessions)
      .values({
        id: "sess-today-pending",
        scheduledDate: "2026-06-11",
        slot: "morning",
        skillUsed: "streak-saver",
        mainVideoIdsJson: [],
        status: "pending",
      })
      .run();

    const firedRes = await runPathfitTick(db, {
      now: nextDay,
      slot: "five_min_nudge",
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(firedRes.results[0]?.status).toBe("completed");
    expect(firedRes.results[0]?.notified).toBe(true);
    expect(sentEvents[0]?.tag).toBe("nudge");
    expect(sentEvents[0]?.url).toBe("/s/sess-today-pending");
  });

  it("handles daytime_sweep Garmin 401 cooldown, evening_retry wonDay/rescue, last_call & night_prep", async () => {
    process.env.GARMIN_PERSONAL_API_KEY = "test-garmin-key";
    process.env.GARMIN_API_BASE_URL = "https://127.0.0.1:19999";

    const garmin401: typeof fetch = async () =>
      new Response("Unauthorized", { status: 401 });

    // daytime_sweep 401 -> needs_reauth -> single alert
    const sweep1 = await runPathfitTick(db, {
      now: new Date("2026-06-15T21:30:00Z"), // 17:30 EDT
      slot: "daytime_sweep",
      garminOptions: { fetchImpl: garmin401 },
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(sweep1.results[0]?.status).toBe("completed");
    expect(sweep1.results[0]?.notified).toBe(true);
    expect(sentEvents[0]?.tag).toBe("garmin_reauth");

    // evening_retry 15m later retries Garmin 401 but respects 24h cooldown (no second garmin_reauth push)
    const eveningRescue = await runPathfitTick(db, {
      now: new Date("2026-06-15T21:45:00Z"), // 17:45 EDT
      slot: "evening_retry",
      garminOptions: { fetchImpl: garmin401 },
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(eveningRescue.results[0]?.status).toBe("completed");
    expect(eveningRescue.results[0]?.sessionId).toMatch(/^sess-/);
    expect(eveningRescue.results[0]?.secondarySessionId).toMatch(/^sess-/);
    expect(sentEvents.filter((e) => e.tag === "garmin_reauth")).toHaveLength(1);
    expect(sentEvents.filter((e) => e.tag === "evening_ready")).toHaveLength(1);

    // last_call at 20:30 EDT reuses the 10m streak-saver created by evening_retry
    const lastCall = await runPathfitTick(db, {
      now: new Date("2026-06-16T00:30:00Z"), // 20:30 EDT Jun 15
      slot: "last_call",
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(lastCall.results[0]?.sessionId).toBe(
      eveningRescue.results[0]?.secondarySessionId
    );
    expect(sentEvents.some((e) => e.tag === "last_call")).toBe(true);

    // night_prep at 21:30 EDT saves chat note and pushes generic night_prep alert
    const nightPrep = await runPathfitTick(db, {
      now: new Date("2026-06-16T01:30:00Z"), // 21:30 EDT Jun 15
      slot: "night_prep",
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(nightPrep.results[0]?.status).toBe("completed");
    expect(sentEvents.some((e) => e.tag === "night_prep")).toBe(true);

    // Next day wonDay via >=15m Garmin activity -> evening_retry sends evening_win, 0 rescue sessions
    const garminOk: typeof fetch = async (input) => {
      const url = input.toString();
      if (url.includes("/token")) {
        return new Response(JSON.stringify({ access_token: makeFakeJwt() }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    db.insert(schema.activityLogs)
      .values({
        id: "walk-win",
        localDate: "2026-06-16",
        source: "garmin",
        category: "cardio",
        durationSec: 1200,
      })
      .run();
    const wonEvening = await runPathfitTick(db, {
      now: new Date("2026-06-16T21:45:00Z"),
      slot: "evening_retry",
      garminOptions: { fetchImpl: garminOk },
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(wonEvening.results[0]?.status).toBe("completed");
    expect(wonEvening.results[0]?.sessionId).toBeUndefined();
    expect(sentEvents[sentEvents.length - 1]?.tag).toBe("evening_win");

    // last_call on won day is skipped
    const skippedLastCall = await runPathfitTick(db, {
      now: new Date("2026-06-17T00:30:00Z"),
      slot: "last_call",
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(skippedLastCall.results[0]?.status).toBe("skipped");
  });

  it("resists YouTube 403 quotaExceeded during sunday_review without leaking API key", async () => {
    process.env.YOUTUBE_API_KEY = "AIza-SECRET-TEST-KEY-999";
    process.env.YOUTUBE_API_BASE_URL = "https://127.0.0.1:19998";

    const ytQuotaFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: { errors: [{ reason: "quotaExceeded" }] },
        }),
        { status: 403, headers: { "content-type": "application/json" } }
      );

    // Seed cross-exercise low-RPE benchmarks to confirm NEW-1-safe overload line
    db.insert(schema.benchmarks)
      .values([
        {
          id: "b-1",
          recordedAt: "2026-06-10",
          category: "strength",
          exerciseName: "Push-up",
          metricValue: 1,
          reps: 15,
          rpe: 5,
          source: "player",
        },
        {
          id: "b-2",
          recordedAt: "2026-06-12",
          category: "strength",
          exerciseName: "Goblet Squat",
          metricValue: 35,
          reps: 10,
          rpe: 6,
          source: "player",
        },
      ])
      .run();

    const review = await runPathfitTick(db, {
      now: new Date("2026-06-14T22:00:00Z"), // Sun 18:00 EDT
      slot: "sunday_review",
      youtubeOptions: { fetchImpl: ytQuotaFetch },
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(review.results[0]?.status).toBe("completed");
    expect(sentEvents[0]?.tag).toBe("sunday_review");

    const notes = db.select().from(schema.chatMessages).all();
    expect(notes.length).toBe(1);
    expect(notes[0]?.content).toContain("quota exceeded");
    expect(notes[0]?.content).toContain("maintain");
    expect(notes[0]?.content).not.toContain("AIza-SECRET-TEST-KEY-999");
  });

  it("emits garmin_key_expiry once per day at <= 14 days (E-16) and skips > 14 days", async () => {
    process.env.GARMIN_KEY_EXPIRES_AT = "2026-07-01";

    // 20 days out -> skipped
    const far = await runPathfitTick(db, {
      now: new Date("2026-06-11T12:00:00Z"),
      slot: "garmin_key_expiry",
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(far.results[0]?.status).toBe("skipped");
    expect(sentEvents).toHaveLength(0);

    // 14 days out -> alerted once
    const soon = await runPathfitTick(db, {
      now: new Date("2026-06-17T12:00:00Z"),
      slot: "garmin_key_expiry",
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(soon.results[0]?.status).toBe("completed");
    expect(soon.results[0]?.notified).toBe(true);
    expect(sentEvents[0]?.tag).toBe("garmin_key_expiry");

    // Same day again -> already_handled
    const repeat = await runPathfitTick(db, {
      now: new Date("2026-06-17T16:00:00Z"),
      slot: "garmin_key_expiry",
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(repeat.results[0]?.status).toBe("already_handled");
    expect(sentEvents).toHaveLength(1);
  });

  it("sanitizes fatal slot errors (<=80 chars, no raw message/PHI) and sends system_error push", async () => {
    const errWithSecret = new Error(
      "secret token=xyz123 https://private.host/api hrv=32 left knee pain"
    );
    errWithSecret.name = `VeryLongCustomErrorName_${"A".repeat(120)}`;
    const code = sanitizeErrorCode(errWithSecret);
    expect(code.length).toBeLessThanOrEqual(80);
    expect(code).not.toContain("xyz123");
    expect(code).not.toContain("hrv");
    expect(code).not.toContain("https://");

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Drop videos so morning_dispatch claims schedule_runs, fails mid-slot, records sanitized error_code, and alerts.
    sqlite.exec("DROP TABLE videos");

    const failed = await runPathfitTick(db, {
      now: new Date("2026-06-18T10:45:00Z"),
      slot: "morning_dispatch",
      notifierOptions: { fetchImpl: pushFetch },
    });
    expect(failed.results[0]?.status).toBe("failed");
    expect(failed.results[0]?.errorCode?.length).toBeLessThanOrEqual(80);
    expect(failed.results[0]?.errorCode).not.toContain("videos");
    expect(sentEvents[0]?.tag).toBe("system_error");
    expect(sentEvents[0]?.body).toBe("Scheduled check encountered an issue.");

    const runRow = db
      .select()
      .from(schema.scheduleRuns)
      .where(eq(schema.scheduleRuns.localDate, "2026-06-18"))
      .get();
    expect(runRow?.status).toBe("failed");
    expect(runRow?.errorCode).toBe(failed.results[0]?.errorCode);

    const logged = errorSpy.mock.calls.flat().join(" ");
    expect(logged).not.toContain("videos");
  });

  it("supports --dry-run CLI execution against an isolated temp DB with zero writes", () => {
    const tmpBase = path.join(os.homedir(), ".cache", "pathfit-test-tmp");
    fs.mkdirSync(tmpBase, { recursive: true, mode: 0o700 });
    const tmpDir = fs.mkdtempSync(path.join(tmpBase, "tick-"));
    const dbPath = path.join(tmpDir, "tick.db");
    try {
      const tsxBin = path.join(REPO_ROOT, "node_modules/.bin/tsx");
      const stdout = execFileSync(
        tsxBin,
        [
          "scripts/pathfit-tick.ts",
          "--dry-run",
          "--now",
          "2026-11-01T11:45:00Z",
        ],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            PATHFIT_DB_PATH: dbPath,
            PATHFIT_NOTIFIER: "none",
            PATHFIT_TZ: "America/New_York",
          },
          timeout: 15_000,
        }
      );
      const parsed = JSON.parse(stdout) as {
        localDate: string;
        dryRun: boolean;
        dueSlots: string[];
        results: Array<{ scheduleId: string; status: string }>;
      };
      expect(parsed.localDate).toBe("2026-11-01");
      expect(parsed.dryRun).toBe(true);
      expect(parsed.dueSlots).toContain("morning_dispatch");
      expect(parsed.results.every((r) => r.status === "dry_run")).toBe(true);

      const checkSqlite = new Database(dbPath, { readonly: true });
      const rows = checkSqlite.prepare("SELECT * FROM schedule_runs").all();
      checkSqlite.close();
      expect(rows).toHaveLength(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
