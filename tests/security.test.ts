import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeCachedDbForTests,
  getDb,
  initDatabaseSchema,
  setDbOverrideForTests,
  type PathFitDb,
} from "../db";
import * as schema from "../db/schema";
import { SEED_VIDEOS, seedDatabase } from "../db/seed";

// Redirect Next.js tsconfig `@/` alias to real workspace modules so route tests run unmocked.
vi.mock("@/lib/dashboard-loader", () =>
  import("../apps/web/src/lib/dashboard-loader")
);
vi.mock("@/lib/format", () => import("../apps/web/src/lib/format"));
vi.mock("@/lib/server-auth", () => import("../apps/web/src/lib/server-auth"));

const execFileSyncMock = vi.fn();
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (...args: unknown[]) => execFileSyncMock(...args),
  };
});

import { verifyTailscaleOwner } from "../lib/auth";
import {
  getAppBaseUrl,
  isDevBypassAuthEnabled,
  isHostedOrProductionEnv,
} from "../lib/env";
import { KEYCHAIN_SERVICES, readSecret } from "../lib/keychain";
import {
  isAllowedHostHeader,
  isLoopbackUrl,
  isSafeHttpUrl,
  isValidIsoCalendarDate,
  isValidSessionId,
  readJsonBodyWithLimit,
  sanitizeRedirectPath,
  verifySameOriginRequest,
} from "../lib/security";
import { logServerError } from "../apps/web/src/lib/server-auth";
import { GET as dashboardGet } from "../apps/web/src/app/api/dashboard/route";
import { POST as garminSyncPost } from "../apps/web/src/app/api/garmin/sync/route";
import { POST as sessionsPost } from "../apps/web/src/app/api/sessions/route";
import {
  GET as sessionGet,
  PATCH as sessionPatch,
} from "../apps/web/src/app/api/sessions/[id]/route";
import { POST as debriefPost } from "../apps/web/src/app/api/sessions/[id]/debrief/route";
import { PATCH as statePatch } from "../apps/web/src/app/api/state/route";

const OWNER_EMAIL = "owner@example.com";
const TEST_BASE = "http://127.0.0.1:3000";

const ENV_KEYS = [
  "NODE_ENV",
  "VERCEL",
  "VERCEL_ENV",
  "APP_BASE_URL",
  "PATHFIT_OWNER_EMAIL",
  "PATHFIT_DEV_BYPASS_AUTH",
  "PATHFIT_DB_PATH",
  "GARMIN_PERSONAL_API_KEY",
  "GARMIN_KEY_EXPIRES_AT",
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

function setNodeEnv(value: string | undefined): void {
  const env = process.env as Record<string, string | undefined>;
  if (value === undefined) {
    delete env.NODE_ENV;
  } else {
    env.NODE_ENV = value;
  }
}

function ownerHeaders(extra?: Record<string, string>): Headers {
  const h = new Headers({
    host: "127.0.0.1:3000",
    origin: TEST_BASE,
    "tailscale-user-login": OWNER_EMAIL,
    "content-type": "application/json",
    ...extra,
  });
  return h;
}

describe("Option A environment & Tailscale owner auth (fail-closed)", () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = snapshotEnv();
    setNodeEnv("test");
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    process.env.APP_BASE_URL = TEST_BASE;
    process.env.PATHFIT_OWNER_EMAIL = OWNER_EMAIL;
    process.env.PATHFIT_DEV_BYPASS_AUTH = "0";
  });

  afterEach(() => {
    restoreEnv(savedEnv);
  });

  it("W-4: isHostedOrProductionEnv fails closed on prod, Vercel, whitespace VERCEL_ENV, and non-loopback APP_BASE_URL", () => {
    expect(isHostedOrProductionEnv()).toBe(false);

    setNodeEnv("production");
    expect(isHostedOrProductionEnv()).toBe(true);
    setNodeEnv("test");

    process.env.VERCEL = "1";
    expect(isHostedOrProductionEnv()).toBe(true);
    delete process.env.VERCEL;

    process.env.VERCEL_ENV = "   "; // whitespace-only MUST fail closed!
    expect(isHostedOrProductionEnv()).toBe(true);
    delete process.env.VERCEL_ENV;

    process.env.APP_BASE_URL = "https://node-01.tail1234.ts.net";
    expect(isHostedOrProductionEnv()).toBe(true);

    process.env.APP_BASE_URL = "not-a-valid-url";
    expect(isHostedOrProductionEnv()).toBe(true);

    process.env.APP_BASE_URL = "http://127.0.0.1:3000";
    expect(isHostedOrProductionEnv()).toBe(false);
    expect(getAppBaseUrl()).toBe("http://127.0.0.1:3000");
  });

  it("enforces fail-closed Tailscale-User-Login matching, Host validation, and rejects duplicate headers", () => {
    // Missing PATHFIT_OWNER_EMAIL -> 401
    delete process.env.PATHFIT_OWNER_EMAIL;
    expect(
      verifyTailscaleOwner(new Headers({ host: "127.0.0.1:3000", "tailscale-user-login": OWNER_EMAIL }))
    ).toMatchObject({ ok: false, status: 401 });
    process.env.PATHFIT_OWNER_EMAIL = OWNER_EMAIL;

    // Missing header -> 401
    expect(
      verifyTailscaleOwner(new Headers({ host: "127.0.0.1:3000" }))
    ).toMatchObject({ ok: false, status: 401 });

    // Empty header -> 401
    expect(
      verifyTailscaleOwner(new Headers({ host: "127.0.0.1:3000", "tailscale-user-login": "   " }))
    ).toMatchObject({ ok: false, status: 401 });

    // Mismatched email -> 403
    expect(
      verifyTailscaleOwner(new Headers({ host: "127.0.0.1:3000", "tailscale-user-login": "other@example.com" }))
    ).toMatchObject({ ok: false, status: 403 });

    // Comma-joined duplicate header -> 403
    expect(
      verifyTailscaleOwner(new Headers({ host: "127.0.0.1:3000", "tailscale-user-login": `${OWNER_EMAIL}, other@example.com` }))
    ).toMatchObject({ ok: false, status: 403 });

    // Mixed case + whitespace -> ok
    expect(
      verifyTailscaleOwner(new Headers({ host: "127.0.0.1:3000", "tailscale-user-login": "  OWNER@EXAMPLE.COM " }))
    ).toEqual({
      ok: true,
      owner: { email: OWNER_EMAIL, via: "tailscale" },
    });

    // Spoofed Host header -> 403
    expect(
      verifyTailscaleOwner(new Headers({ host: "evil.example.com", "tailscale-user-login": OWNER_EMAIL }))
    ).toMatchObject({ ok: false, status: 403 });

    // Configured tailnet Host header -> allowed
    process.env.APP_BASE_URL = "https://node-01.tail1234.ts.net";
    expect(
      verifyTailscaleOwner(
        new Headers({ host: "node-01.tail1234.ts.net", "tailscale-user-login": OWNER_EMAIL })
      )
    ).toEqual({
      ok: true,
      owner: { email: OWNER_EMAIL, via: "tailscale" },
    });
  });

  it("restricts PATHFIT_DEV_BYPASS_AUTH strictly to non-prod + loopback APP_BASE_URL + loopback Host", () => {
    process.env.PATHFIT_DEV_BYPASS_AUTH = "1";
    setNodeEnv("development");
    process.env.APP_BASE_URL = "http://127.0.0.1:3000";

    expect(isDevBypassAuthEnabled()).toBe(true);
    expect(verifyTailscaleOwner(new Headers({ host: "127.0.0.1:3000" }))).toEqual({
      ok: true,
      owner: { email: OWNER_EMAIL, via: "dev_bypass" },
    });

    // Missing Host header must NOT activate dev bypass
    expect(verifyTailscaleOwner(new Headers())).toMatchObject({ ok: false, status: 401 });

    // Non-loopback Host must NOT activate dev bypass
    expect(verifyTailscaleOwner(new Headers({ host: "node-01.tail1234.ts.net" }))).toMatchObject({
      ok: false,
      status: 403,
    });

    // Production blocks dev bypass
    setNodeEnv("production");
    expect(isDevBypassAuthEnabled()).toBe(false);
    expect(verifyTailscaleOwner(new Headers({ host: "127.0.0.1:3000" }))).toMatchObject({
      ok: false,
      status: 401,
    });

    // Non-loopback APP_BASE_URL blocks dev bypass even outside NODE_ENV=production
    setNodeEnv("development");
    process.env.APP_BASE_URL = "https://node-01.tail1234.ts.net";
    expect(isDevBypassAuthEnabled()).toBe(false);
  });
});

describe("Security validators (CSRF, URL, dates, IDs, redirects, body caps)", () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = snapshotEnv();
    process.env.APP_BASE_URL = TEST_BASE;
  });

  afterEach(() => {
    restoreEnv(savedEnv);
  });

  it("W-11: verifySameOriginRequest enforces Sec-Fetch-Site -> Origin -> Referer and fails closed when all 3 are absent", () => {
    // Missing Origin, Referer, and Sec-Fetch-Site -> FAIL CLOSED
    expect(
      verifySameOriginRequest(new Request(`${TEST_BASE}/api/state`, { method: "PATCH" }))
    ).toBe(false);

    // Explicit cross-site blocked even with matching Origin
    expect(
      verifySameOriginRequest(
        new Request(`${TEST_BASE}/api/state`, {
          method: "PATCH",
          headers: { origin: TEST_BASE, "sec-fetch-site": "cross-site" },
        })
      )
    ).toBe(false);

    // Origin: null blocked
    expect(
      verifySameOriginRequest(
        new Request(`${TEST_BASE}/api/state`, {
          method: "PATCH",
          headers: { origin: "null" },
        })
      )
    ).toBe(false);

    // Spoofed X-Forwarded-Host ignored
    expect(
      verifySameOriginRequest(
        new Request(`${TEST_BASE}/api/state`, {
          method: "PATCH",
          headers: {
            origin: "https://evil.example.com",
            "x-forwarded-host": "evil.example.com",
          },
        })
      )
    ).toBe(false);

    // Referer fallback accepts same-origin and rejects cross-origin
    expect(
      verifySameOriginRequest(
        new Request(`${TEST_BASE}/api/state`, {
          method: "PATCH",
          headers: { referer: `${TEST_BASE}/` },
        })
      )
    ).toBe(true);
    expect(
      verifySameOriginRequest(
        new Request(`${TEST_BASE}/api/state`, {
          method: "PATCH",
          headers: { referer: "https://evil.example.com/phish" },
        })
      )
    ).toBe(false);

    // Explicit Sec-Fetch-Site: same-origin without Origin/Referer allowed
    expect(
      verifySameOriginRequest(
        new Request(`${TEST_BASE}/api/state`, {
          method: "PATCH",
          headers: { "sec-fetch-site": "same-origin" },
        })
      )
    ).toBe(true);

    // Sec-Fetch-Site: same-site or none without Origin/Referer rejected
    expect(
      verifySameOriginRequest(
        new Request(`${TEST_BASE}/api/state`, {
          method: "PATCH",
          headers: { "sec-fetch-site": "same-site" },
        })
      )
    ).toBe(false);
  });

  it("validates real ISO calendar dates and rejects impossible dates", () => {
    expect(isValidIsoCalendarDate("2026-12-23")).toBe(true);
    expect(isValidIsoCalendarDate("2024-02-29")).toBe(true);
    expect(isValidIsoCalendarDate("2026-02-29")).toBe(false);
    expect(isValidIsoCalendarDate("2026-04-31")).toBe(false);
    expect(isValidIsoCalendarDate("2026-99-99")).toBe(false);
    expect(isValidIsoCalendarDate("0000-01-01")).toBe(false);
    expect(isValidIsoCalendarDate("2019-12-31")).toBe(false);
    expect(isValidIsoCalendarDate("2101-01-01")).toBe(false);
  });

  it("W-2 / A-15: validates safe HTTP URLs, loopback URLs, Host headers, session IDs, and redirect paths", () => {
    expect(isSafeHttpUrl("https://personal.connectapi.garmin.com")).toBe(true);
    expect(isSafeHttpUrl("http://127.0.0.1:11434")).toBe(true);
    expect(isSafeHttpUrl("http://localhost:3000")).toBe(true);
    expect(isSafeHttpUrl("http://[::1]:3000")).toBe(true);
    expect(isSafeHttpUrl("http://example.com")).toBe(false); // remote cleartext blocked
    expect(isSafeHttpUrl("https://user:pass@example.com")).toBe(false); // userinfo blocked
    expect(isSafeHttpUrl("http://169.254.169.254/latest/meta-data/")).toBe(false);
    expect(isSafeHttpUrl("https://169.254.169.254/")).toBe(false);
    expect(isSafeHttpUrl("http://0.0.0.0:3000")).toBe(false);
    expect(isSafeHttpUrl("https://metadata.google.internal/")).toBe(false);

    expect(isLoopbackUrl("http://127.0.0.1:11434")).toBe(true);
    expect(isLoopbackUrl("https://node-01.tail1234.ts.net")).toBe(false);
    expect(isLoopbackUrl("http://user@127.0.0.1:11434")).toBe(false);

    expect(isAllowedHostHeader("127.0.0.1:3000")).toBe(true);
    expect(isAllowedHostHeader("[::1]:3000")).toBe(true);
    expect(isAllowedHostHeader("127.0.0.1:3000, evil.com")).toBe(false);
    expect(isAllowedHostHeader("evil.com", "https://node-01.tail1234.ts.net")).toBe(false);
    expect(isAllowedHostHeader("node-01.tail1234.ts.net", "https://node-01.tail1234.ts.net")).toBe(true);

    expect(isValidSessionId("sess-550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(isValidSessionId("../../etc/passwd")).toBe(false);
    expect(isValidSessionId("a")).toBe(false);
    expect(isValidSessionId("x".repeat(81))).toBe(false);

    expect(sanitizeRedirectPath("/")).toBe("/");
    expect(sanitizeRedirectPath("/s/sess-1234")).toBe("/s/sess-1234");
    expect(sanitizeRedirectPath("//evil.com")).toBe("/");
    expect(sanitizeRedirectPath("/\\evil.com")).toBe("/");
    expect(sanitizeRedirectPath("/%2f%2fevil.com")).toBe("/");
    expect(sanitizeRedirectPath("/api/dashboard")).toBe("/");
  });

  it("enforces streaming byte cap (413) even when Content-Length is spoofed", async () => {
    const payload = JSON.stringify({ pad: "a".repeat(200) });
    const req = new Request(`${TEST_BASE}/api/state`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "5" },
      body: payload,
    });
    const res = await readJsonBodyWithLimit(req, 64);
    expect(res).toEqual({
      ok: false,
      status: 413,
      error: "Request body too large",
    });
  });
});

describe("lib/keychain.ts safe secret lookup", () => {
  const originalPlatform = process.platform;
  const originalEnvVal = process.env.GARMIN_PERSONAL_API_KEY;

  beforeEach(() => {
    execFileSyncMock.mockReset();
    delete process.env.GARMIN_PERSONAL_API_KEY;
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
    if (originalEnvVal === undefined) {
      delete process.env.GARMIN_PERSONAL_API_KEY;
    } else {
      process.env.GARMIN_PERSONAL_API_KEY = originalEnvVal;
    }
  });

  it("prefers env var fallback and invokes /usr/bin/security via execFileSync on darwin", () => {
    process.env.GARMIN_PERSONAL_API_KEY = "env-override-key";
    expect(
      readSecret({
        envVar: "GARMIN_PERSONAL_API_KEY",
        keychainService: KEYCHAIN_SERVICES.garminKey,
      })
    ).toBe("env-override-key");
    expect(execFileSyncMock).not.toHaveBeenCalled();

    delete process.env.GARMIN_PERSONAL_API_KEY;
    Object.defineProperty(process, "platform", { value: "darwin" });
    execFileSyncMock.mockReturnValue("keychain-secret-value\n");

    const val = readSecret({
      envVar: "GARMIN_PERSONAL_API_KEY",
      keychainService: KEYCHAIN_SERVICES.garminKey,
    });
    expect(val).toBe("keychain-secret-value");
    expect(execFileSyncMock).toHaveBeenCalledWith(
      "/usr/bin/security",
      ["find-generic-password", "-s", "pathfit-garmin-key", "-a", "owner", "-w"],
      expect.objectContaining({ encoding: "utf8", timeout: 5000 })
    );

    // Rejects unsafe service names with shell metacharacters or leading '-'
    execFileSyncMock.mockClear();
    expect(
      readSecret({
        envVar: "GARMIN_PERSONAL_API_KEY",
        keychainService: "bad;rm -rf /",
      })
    ).toBeNull();
    expect(
      readSecret({
        envVar: "GARMIN_PERSONAL_API_KEY",
        keychainService: "-flag-injection",
      })
    ).toBeNull();
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it("prefers macOS Keychain over env-var fallback on darwin production/hosted envs", () => {
    const prevNodeEnv = process.env.NODE_ENV;
    Object.defineProperty(process, "platform", { value: "darwin" });
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    process.env.GARMIN_PERSONAL_API_KEY = "env-fallback-key";

    try {
      execFileSyncMock.mockReturnValue("keychain-prod-key\n");
      expect(
        readSecret({
          envVar: "GARMIN_PERSONAL_API_KEY",
          keychainService: KEYCHAIN_SERVICES.garminKey,
        })
      ).toBe("keychain-prod-key");
      expect(execFileSyncMock).toHaveBeenCalledTimes(1);

      // Falls back to env var if Keychain entry is absent
      execFileSyncMock.mockImplementation(() => {
        throw new Error("not found");
      });
      expect(
        readSecret({
          envVar: "GARMIN_PERSONAL_API_KEY",
          keychainService: KEYCHAIN_SERVICES.garminKey,
        })
      ).toBe("env-fallback-key");
    } finally {
      if (prevNodeEnv === undefined) {
        delete (process.env as Record<string, string | undefined>).NODE_ENV;
      } else {
        (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      }
    }
  });
});

describe("API routes, NEW-3, W-16 allowlists, CSP, and SQLite permissions", () => {
  let sqlite: Database.Database;
  let db: PathFitDb;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(async () => {
    savedEnv = snapshotEnv();
    setNodeEnv("test");
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    process.env.APP_BASE_URL = TEST_BASE;
    process.env.PATHFIT_OWNER_EMAIL = OWNER_EMAIL;
    process.env.PATHFIT_DEV_BYPASS_AUTH = "0";
    process.env.GARMIN_KEY_EXPIRES_AT = "2027-06-01";

    sqlite = new Database(":memory:");
    initDatabaseSchema(sqlite);
    db = drizzle(sqlite, { schema });
    setDbOverrideForTests(db, sqlite);
    await seedDatabase(db);
  });

  afterEach(() => {
    setDbOverrideForTests(null, null);
    sqlite.close();
    restoreEnv(savedEnv);
  });

  it("enforces 415 on non-JSON mutations and validates /api/garmin/sync empty-body + legacy field rejection + 429 cooldown", async () => {
    const textStateReq = new NextRequest(`${TEST_BASE}/api/state`, {
      method: "PATCH",
      headers: ownerHeaders({ "content-type": "text/plain" }),
      body: JSON.stringify({ rampModeEnabled: false }),
    });
    expect((await statePatch(textStateReq)).status).toBe(415);

    const textSessReq = new NextRequest(`${TEST_BASE}/api/sessions`, {
      method: "POST",
      headers: ownerHeaders({ "content-type": "application/x-www-form-urlencoded" }),
      body: "skillUsed=morning-strength",
    });
    expect((await sessionsPost(textSessReq)).status).toBe(415);

    // Rejects legacy rotatedEncryptedTokens strictly (400)
    const legacySyncReq = new NextRequest(`${TEST_BASE}/api/garmin/sync`, {
      method: "POST",
      headers: ownerHeaders(),
      body: JSON.stringify({
        rotatedEncryptedTokens: { ciphertext: "a", iv: "b", authTag: "c" },
      }),
    });
    expect((await garminSyncPost(legacySyncReq)).status).toBe(400);

    // Rejects impossible calendar date (400)
    const badDateSync = new NextRequest(`${TEST_BASE}/api/garmin/sync`, {
      method: "POST",
      headers: ownerHeaders(),
      body: JSON.stringify({ localDate: "2026-02-29" }),
    });
    expect((await garminSyncPost(badDateSync)).status).toBe(400);

    // Empty body without Content-Type allowed -> unconfigured (200)
    const emptyHeaders = ownerHeaders();
    emptyHeaders.delete("content-type");
    const emptySyncReq = new NextRequest(`${TEST_BASE}/api/garmin/sync`, {
      method: "POST",
      headers: emptyHeaders,
    });
    const emptySyncRes = await garminSyncPost(emptySyncReq);
    expect(emptySyncRes.status).toBe(200);
    expect((await emptySyncRes.json()).status).toBe("unconfigured");

    // Recent sync triggers 429 cooldown with Retry-After header
    db.update(schema.appState)
      .set({ lastGarminSyncAt: new Date() })
      .where(eq(schema.appState.id, 1))
      .run();
    const cooldownReq = new NextRequest(`${TEST_BASE}/api/garmin/sync`, {
      method: "POST",
      headers: emptyHeaders,
    });
    const cooldownRes = await garminSyncPost(cooldownReq);
    expect(cooldownRes.status).toBe(429);
    expect(Number(cooldownRes.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await cooldownRes.json()).status).toBe("cooldown");
  });

  it("W-16(c): POST /api/sessions rejects unknown video IDs and impossible calendar dates", async () => {
    const unknownVidReq = new NextRequest(`${TEST_BASE}/api/sessions`, {
      method: "POST",
      headers: ownerHeaders(),
      body: JSON.stringify({
        skillUsed: "morning-strength",
        mainVideoIds: ["vid-does-not-exist"],
      }),
    });
    expect((await sessionsPost(unknownVidReq)).status).toBe(400);

    const badDateReq = new NextRequest(`${TEST_BASE}/api/sessions`, {
      method: "POST",
      headers: ownerHeaders(),
      body: JSON.stringify({
        skillUsed: "morning-strength",
        scheduledDate: "2026-04-31",
      }),
    });
    expect((await sessionsPost(badDateReq)).status).toBe(400);

    const validReq = new NextRequest(`${TEST_BASE}/api/sessions`, {
      method: "POST",
      headers: ownerHeaders(),
      body: JSON.stringify({
        skillUsed: "morning-strength",
        scheduledDate: "2026-12-18",
        mainVideoIds: [SEED_VIDEOS.find((v) => v.bucket === "strength")!.id],
      }),
    });
    const validRes = await sessionsPost(validReq);
    expect(validRes.status).toBe(201);
  });

  it("NEW-3: PATCH /api/sessions/[id] completes via completeSessionWithDebrief idempotently and rejects completed -> skipped/deferred with 409", async () => {
    const { getEasternDateString } = await import("../lib/coaching-rules");
    const todayEt = getEasternDateString();
    const createReq = new NextRequest(`${TEST_BASE}/api/sessions`, {
      method: "POST",
      headers: ownerHeaders(),
      body: JSON.stringify({
        skillUsed: "morning-strength",
        scheduledDate: todayEt,
        mainVideoIds: [SEED_VIDEOS.find((v) => v.bucket === "strength")!.id],
      }),
    });
    const createBody = await (await sessionsPost(createReq)).json();
    const sessionId = createBody.sessionId as string;

    // First completion via PATCH creates activity log, updates streak/ramp/strength/lastPlayedAt
    const patch1 = await sessionPatch(
      new NextRequest(`${TEST_BASE}/api/sessions/${sessionId}`, {
        method: "PATCH",
        headers: ownerHeaders(),
        body: JSON.stringify({ status: "completed" }),
      }),
      { params: Promise.resolve({ id: sessionId }) }
    );
    expect(patch1.status).toBe(200);
    const body1 = await patch1.json();
    const firstCompletedAt = body1.session.completedAt as string;
    expect(firstCompletedAt).toBeTruthy();

    expect(db.select().from(schema.activityLogs).all()).toHaveLength(1);
    const state1 = db.select().from(schema.appState).where(eq(schema.appState.id, 1)).get()!;
    expect(state1.weeklyStrengthCount).toBe(1);
    expect(state1.currentStreak).toBe(1);
    expect(state1.rampCompletedMornings).toBe(1);

    // Repeat completion via PATCH is idempotent and preserves original completedAt
    await new Promise((r) => setTimeout(r, 10));
    const patch2 = await sessionPatch(
      new NextRequest(`${TEST_BASE}/api/sessions/${sessionId}`, {
        method: "PATCH",
        headers: ownerHeaders(),
        body: JSON.stringify({ status: "completed" }),
      }),
      { params: Promise.resolve({ id: sessionId }) }
    );
    const body2 = await patch2.json();
    expect(body2.session.completedAt).toBe(firstCompletedAt);
    expect(db.select().from(schema.activityLogs).all()).toHaveLength(1);
    expect(
      db.select().from(schema.appState).where(eq(schema.appState.id, 1)).get()!.rampCompletedMornings
    ).toBe(1);

    // Invalid completed -> skipped / deferred_evening returns 409 Conflict
    const skipRes = await sessionPatch(
      new NextRequest(`${TEST_BASE}/api/sessions/${sessionId}`, {
        method: "PATCH",
        headers: ownerHeaders(),
        body: JSON.stringify({ status: "skipped" }),
      }),
      { params: Promise.resolve({ id: sessionId }) }
    );
    expect(skipRes.status).toBe(409);

    const deferRes = await sessionPatch(
      new NextRequest(`${TEST_BASE}/api/sessions/${sessionId}`, {
        method: "PATCH",
        headers: ownerHeaders(),
        body: JSON.stringify({ status: "deferred_evening" }),
      }),
      { params: Promise.resolve({ id: sessionId }) }
    );
    expect(deferRes.status).toBe(409);

    // deferToEvening via PATCH /api/state MUST NOT downgrade completed session
    const stateDeferRes = await statePatch(
      new NextRequest(`${TEST_BASE}/api/state`, {
        method: "PATCH",
        headers: ownerHeaders(),
        body: JSON.stringify({ deferToEvening: todayEt }),
      })
    );
    expect(stateDeferRes.status).toBe(200);
    const checkSession = await sessionGet(
      new NextRequest(`${TEST_BASE}/api/sessions/${sessionId}`, {
        headers: ownerHeaders(),
      }),
      { params: Promise.resolve({ id: sessionId }) }
    );
    expect((await checkSession.json()).session.status).toBe("completed");
  });

  it("W-16(a): GET /api/dashboard and POST /api/sessions/[id]/debrief use explicit appState allowlist with zero vo2Max/restingHr/weightLbs/garminEmail/isDemo leak", async () => {
    const dashRes = await dashboardGet(
      new NextRequest(`${TEST_BASE}/api/dashboard`, { headers: ownerHeaders() })
    );
    expect(dashRes.status).toBe(200);
    const dash = await dashRes.json();
    expect("isDemo" in dash).toBe(false);
    expect(dash.appState.garminKeyExpiresAt).toBe("2027-06-01");
    for (const forbidden of ["vo2Max", "restingHr", "weightLbs", "garminEmail", "encryptedTokens"]) {
      expect(forbidden in dash.appState).toBe(false);
    }

    const createRes = await sessionsPost(
      new NextRequest(`${TEST_BASE}/api/sessions`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          skillUsed: "morning-strength",
          scheduledDate: "2026-12-19",
          mainVideoIds: [SEED_VIDEOS.find((v) => v.bucket === "strength")!.id],
        }),
      })
    );
    const { sessionId } = await createRes.json();

    const debriefRes = await debriefPost(
      new NextRequest(`${TEST_BASE}/api/sessions/${sessionId}/debrief`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          rpe: 7,
          trainerNote: "Felt strong",
          exerciseName: "Goblet Squat",
          weight: 45,
          reps: 10,
        }),
      }),
      { params: Promise.resolve({ id: sessionId }) }
    );
    expect(debriefRes.status).toBe(200);
    const debrief = await debriefRes.json();
    expect(debrief.appState.garminKeyExpiresAt).toBe("2027-06-01");
    for (const forbidden of ["vo2Max", "restingHr", "weightLbs", "garminEmail", "encryptedTokens"]) {
      expect(forbidden in debrief.appState).toBe(false);
    }
  });

  it("PATCH /api/state validates manual duration 1..480, real dates, and UC... channel IDs", async () => {
    expect(
      (
        await statePatch(
          new NextRequest(`${TEST_BASE}/api/state`, {
            method: "PATCH",
            headers: ownerHeaders(),
            body: JSON.stringify({
              logManualActivity: { category: "cardio", durationMin: 0 },
            }),
          })
        )
      ).status
    ).toBe(400);

    expect(
      (
        await statePatch(
          new NextRequest(`${TEST_BASE}/api/state`, {
            method: "PATCH",
            headers: ownerHeaders(),
            body: JSON.stringify({
              logManualActivity: { category: "cardio", durationMin: 481 },
            }),
          })
        )
      ).status
    ).toBe(400);

    expect(
      (
        await statePatch(
          new NextRequest(`${TEST_BASE}/api/state`, {
            method: "PATCH",
            headers: ownerHeaders(),
            body: JSON.stringify({
              addChannel: {
                channelId: "INVALID",
                channelName: "Bad",
                defaultBucket: "strength",
              },
            }),
          })
        )
      ).status
    ).toBe(400);

    expect(
      (
        await statePatch(
          new NextRequest(`${TEST_BASE}/api/state`, {
            method: "PATCH",
            headers: ownerHeaders(),
            body: JSON.stringify({ markRestDay: "2026-99-99" }),
          })
        )
      ).status
    ).toBe(400);
  });

  it("W-12: next.config.ts emits hardened CSP, X-Robots-Tag, worker-src, usb=(), bluetooth=(), no-store on /sw.js, and conditional upgrade-insecure-requests", async () => {
    vi.resetModules();
    setNodeEnv("production");
    process.env.APP_BASE_URL = "https://node-01.tail1234.ts.net";
    const httpsConfig = (await import("../apps/web/next.config")).default;
    const httpsRules = await httpsConfig.headers!();
    const globalHeaders = Object.fromEntries(
      httpsRules.find((r) => r.source === "/:path*")!.headers.map((h) => [h.key, h.value])
    );
    const csp = globalHeaders["Content-Security-Policy"];
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain("fonts.googleapis.com");
    expect(csp).not.toContain("fonts.gstatic.com");
    expect(csp).toContain("frame-src https://www.youtube-nocookie.com;");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("upgrade-insecure-requests");
    expect(globalHeaders["X-Robots-Tag"]).toBe("noindex, nofollow, noarchive");
    expect(globalHeaders["Referrer-Policy"]).toBe("strict-origin-when-cross-origin");
    expect(globalHeaders["Permissions-Policy"]).toContain("usb=()");
    expect(globalHeaders["Permissions-Policy"]).toContain("bluetooth=()");
    expect(httpsRules.some((r) => r.source === "/sw.js")).toBe(true);
    expect(httpsConfig.serverExternalPackages).toEqual(["better-sqlite3"]);

    // Loopback HTTP omits upgrade-insecure-requests
    vi.resetModules();
    setNodeEnv("development");
    process.env.APP_BASE_URL = "http://127.0.0.1:3000";
    const httpConfig = (await import("../apps/web/next.config")).default;
    const httpRules = await httpConfig.headers!();
    const httpCsp = httpRules
      .find((r) => r.source === "/:path*")!
      .headers.find((h) => h.key === "Content-Security-Policy")!.value;
    expect(httpCsp).not.toContain("upgrade-insecure-requests");
  });

  it("logServerError sanitizes logs to error class name only (never message/secrets/PHI)", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      logServerError("test-op", new TypeError("Bearer secret-token HRV=42 https://example.com"));
      expect(spy).toHaveBeenCalledTimes(1);
      const logged = String(spy.mock.calls[0][0]);
      expect(logged).toContain("TypeError");
      expect(logged).not.toContain("secret-token");
      expect(logged).not.toContain("HRV=42");
      expect(logged).not.toContain("example.com");
    } finally {
      spy.mockRestore();
    }
  });

  it("db/index.ts creates DB dir 0o700, file 0o600, and applies hardened SQLite PRAGMAs", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pathfit-sqlite-perm-"));
    const dbDir = path.join(tempDir, "nested");
    const dbFile = path.join(dbDir, "pathfit.db");
    const raw = new Database(":memory:");
    try {
      initDatabaseSchema(raw);
      expect(raw.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(raw.pragma("busy_timeout", { simple: true })).toBe(5000);
      expect(raw.pragma("synchronous", { simple: true })).toBe(2); // FULL
      expect(raw.pragma("trusted_schema", { simple: true })).toBe(0);

      // Test real file permissions via getDb() with override cleared
      setDbOverrideForTests(null, null);
      process.env.PATHFIT_DB_PATH = dbFile;
      const fileDb = getDb();
      fileDb.select().from(schema.appState).all();

      const dirMode = fs.statSync(dbDir).mode & 0o777;
      const fileMode = fs.statSync(dbFile).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(fileMode).toBe(0o600);
    } finally {
      raw.close();
      closeCachedDbForTests();
      setDbOverrideForTests(db, sqlite);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("Pair 14: POST /api/sessions excludes videos belonging to disabled youtube_channels", async () => {
    // Disable every seeded channel except one synthetic channel whose videos cover all stages.
    const allChannels = db.select().from(schema.youtubeChannels).all();
    for (const ch of allChannels) {
      db.update(schema.youtubeChannels)
        .set({ enabled: false })
        .where(eq(schema.youtubeChannels.id, ch.id))
        .run();
    }

    const enabledChannelName = "Enabled Only Creator";
    db.insert(schema.youtubeChannels)
      .values({
        id: "ch-enabled-only",
        channelId: "UCenabledonly00000000001",
        channelName: enabledChannelName,
        defaultBucket: "strength",
        enabled: true,
      })
      .run();

    db.insert(schema.videos)
      .values([
        {
          id: "vid-enabled-wu",
          youtubeId: "enWarmup001",
          channelName: enabledChannelName,
          title: "Enabled Warmup",
          bucket: "warmup",
          difficultyTier: 1,
          durationSec: 300,
        },
        {
          id: "vid-enabled-main",
          youtubeId: "enMain00001",
          channelName: enabledChannelName,
          title: "Enabled Main Strength",
          bucket: "strength",
          difficultyTier: 1,
          durationSec: 1500,
        },
        {
          id: "vid-enabled-cd",
          youtubeId: "enCool00001",
          channelName: enabledChannelName,
          title: "Enabled Cooldown",
          bucket: "cooldown",
          difficultyTier: 1,
          durationSec: 300,
        },
      ])
      .run();

    const res = await sessionsPost(
      new NextRequest(`${TEST_BASE}/api/sessions`, {
        method: "POST",
        headers: ownerHeaders(),
        body: JSON.stringify({
          skillUsed: "morning-strength",
          bucket: "strength",
          scheduledDate: "2026-12-19",
          difficultyTier: 1,
          targetDurationMin: 25,
        }),
      })
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.session.warmupVideo?.id).toBe("vid-enabled-wu");
    expect(body.session.mainVideos.map((v: { id: string }) => v.id)).toEqual([
      "vid-enabled-main",
    ]);
    expect(body.session.cooldownVideo?.id).toBe("vid-enabled-cd");
  });
});
