import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDbOverrideForTests, type PathFitDb } from "../db";
import * as schema from "../db/schema";

// Redirect Next.js tsconfig `@/` alias to real workspace modules so route tests run unmocked.
vi.mock("@/lib/dashboard-loader", () =>
  import("../apps/web/src/lib/dashboard-loader")
);
vi.mock("@/lib/demo-store", () => import("../apps/web/src/lib/demo-store"));
vi.mock("@/lib/format", () => import("../apps/web/src/lib/format"));
vi.mock("@/lib/server-auth", () => import("../apps/web/src/lib/server-auth"));

const VECTOR_KEY_B64 = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
const VECTOR_IV_B64 = "AAECAwQFBgcICQoL";
const VECTOR_CIPHERTEXT_B64 = "VsfTGbV0vY6S/gHfBae3bZIqL6VSnk66XQ==";
const VECTOR_AUTH_TAG_B64 = "Lz4uMWj8xCBF2yS2aTKMgA==";
const STRONG_INTERNAL_SECRET = "pathfit-internal-secret-0123456789";
const STRONG_AUTH_SECRET = "better-auth-secret-0123456789abcdef0123456789";

const SECURITY_DDL = `
CREATE TABLE IF NOT EXISTS baseline_snapshots (
  id text PRIMARY KEY,
  captured_at date NOT NULL,
  weight_lbs real,
  vo2_max real,
  resting_hr integer,
  avg_weekly_intensity_mins integer,
  benchmarks_json jsonb
);
CREATE TABLE IF NOT EXISTS objectives (
  id text PRIMARY KEY,
  title text NOT NULL,
  start_date date NOT NULL,
  target_date date NOT NULL,
  status text NOT NULL DEFAULT 'active'
);
CREATE TABLE IF NOT EXISTS key_results (
  id text PRIMARY KEY,
  objective_id text NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
  metric_type text NOT NULL,
  label text NOT NULL,
  baseline_value real NOT NULL,
  current_value real NOT NULL,
  target_value real NOT NULL,
  unit text NOT NULL,
  source text NOT NULL
);
CREATE TABLE IF NOT EXISTS benchmarks (
  id text PRIMARY KEY,
  recorded_at date NOT NULL,
  category text NOT NULL,
  exercise_name text NOT NULL,
  metric_value real NOT NULL,
  reps integer,
  rpe integer,
  source text NOT NULL
);
CREATE TABLE IF NOT EXISTS youtube_channels (
  id text PRIMARY KEY,
  channel_id text NOT NULL UNIQUE,
  channel_name text NOT NULL,
  default_bucket text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  last_refreshed_at timestamptz
);
CREATE TABLE IF NOT EXISTS videos (
  id text PRIMARY KEY,
  youtube_id text NOT NULL UNIQUE,
  channel_name text NOT NULL,
  title text NOT NULL,
  bucket text NOT NULL,
  difficulty_tier integer NOT NULL DEFAULT 1,
  duration_sec integer NOT NULL,
  last_played_at timestamptz
);
CREATE TABLE IF NOT EXISTS workout_sessions (
  id text PRIMARY KEY,
  scheduled_date date NOT NULL,
  skill_used text NOT NULL,
  warmup_video_id text REFERENCES videos(id) ON DELETE SET NULL,
  main_video_ids_json jsonb NOT NULL,
  cooldown_video_id text REFERENCES videos(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'pending',
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS activity_logs (
  id text PRIMARY KEY,
  local_date date NOT NULL,
  started_at timestamptz,
  source text NOT NULL,
  category text NOT NULL,
  duration_sec integer NOT NULL,
  rpe integer,
  session_id text REFERENCES workout_sessions(id) ON DELETE SET NULL,
  garmin_activity_id text UNIQUE,
  avg_hr integer,
  calories integer,
  trainer_note text
);
CREATE TABLE IF NOT EXISTS app_state (
  id integer PRIMARY KEY DEFAULT 1,
  ramp_mode_enabled boolean NOT NULL DEFAULT true,
  ramp_completed_mornings integer NOT NULL DEFAULT 0,
  deferred_to_evening_date date,
  rest_day_date date,
  current_streak integer NOT NULL DEFAULT 0,
  longest_streak integer NOT NULL DEFAULT 0,
  streak_freezes integer NOT NULL DEFAULT 0,
  last_active_date date,
  weekly_intensity_mins integer NOT NULL DEFAULT 0,
  weekly_strength_count integer NOT NULL DEFAULT 0,
  garmin_status text NOT NULL DEFAULT 'unconfigured',
  garmin_needs_reauth_alerted_at timestamptz,
  last_garmin_sync_at timestamptz,
  last_overnight_sleep_hours real,
  last_overnight_hrv real,
  baseline_hrv real,
  athlete_profile_json jsonb
);
CREATE TABLE IF NOT EXISTS garmin_credentials (
  id integer PRIMARY KEY DEFAULT 1,
  encrypted_tokens text NOT NULL,
  iv text NOT NULL,
  auth_tag text NOT NULL,
  garmin_email text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "user" (
  id text PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  email_verified boolean NOT NULL DEFAULT false,
  image text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS session (
  id text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  token text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  ip_address text,
  user_agent text,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS account (
  id text PRIMARY KEY,
  account_id text NOT NULL,
  provider_id text NOT NULL,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  scope text,
  password text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS verification (
  id text PRIMARY KEY,
  identifier text NOT NULL,
  value text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

const ENV_KEYS = [
  "NODE_ENV",
  "VERCEL",
  "VERCEL_ENV",
  "ALLOWED_OWNER_EMAIL",
  "BETTER_AUTH_SECRET",
  "BETTER_AUTH_URL",
  "PATHFIT_DEV_BYPASS_AUTH",
  "PATHFIT_INTERNAL_SECRET",
  "GARMIN_TOKEN_ENCRYPTION_KEY",
  "GARMIN_INTERNAL_URL",
  "GARMIN_SERVICE_URL",
  "DATABASE_URL",
  "TELEGRAM_ALLOWED_USER_ID",
  "TELEGRAM_CHAT_ID",
  "TELEGRAM_BOT_USERNAME",
] as const;

let savedEnv: Record<string, string | undefined> = {};

function clearEnvKeys() {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
}

async function createPgliteDb(): Promise<{ client: PGlite; db: PathFitDb }> {
  const client = new PGlite();
  await client.exec(SECURITY_DDL);
  const db = drizzle(client, { schema }) as unknown as PathFitDb;
  return { client, db };
}

function makeThrowingDb(errorMessage: string): PathFitDb {
  const fail = () => Promise.reject(new Error(errorMessage));
  const chain: Record<string, unknown> = {};
  for (const method of [
    "from",
    "where",
    "orderBy",
    "limit",
    "values",
    "set",
    "onConflictDoNothing",
    "onConflictDoUpdate",
    "returning",
  ]) {
    chain[method] = () => chain;
  }
  chain.then = (resolve: unknown, reject: (err: unknown) => unknown) =>
    fail().then(resolve as (v: never) => unknown, reject);
  chain.catch = (reject: (err: unknown) => unknown) => fail().catch(reject);

  return {
    select: () => chain,
    insert: () => chain,
    update: () => chain,
    delete: () => chain,
  } as unknown as PathFitDb;
}

function setNodeEnv(value: string) {
  (process.env as Record<string, string | undefined>).NODE_ENV = value;
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
  }
  clearEnvKeys();
  setNodeEnv("test");
  vi.restoreAllMocks();
});

afterEach(() => {
  setDbOverrideForTests(null);
  const mutableEnv = process.env as Record<string, string | undefined>;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete mutableEnv[key];
    } else {
      mutableEnv[key] = savedEnv[key];
    }
  }
});

describe("1. Env & owner-lock fail-closed", () => {
  it("isHostedOrProductionEnv returns true for production, VERCEL=1, or preview and false locally", async () => {
    const envMod = (await import("../lib/env")) as Record<string, unknown>;
    expect(typeof envMod.isHostedOrProductionEnv).toBe("function");
    const isHostedOrProductionEnv = envMod.isHostedOrProductionEnv as () => boolean;

    setNodeEnv("development");
    expect(isHostedOrProductionEnv()).toBe(false);

    setNodeEnv("production");
    expect(isHostedOrProductionEnv()).toBe(true);

    setNodeEnv("development");
    process.env.VERCEL = "1";
    expect(isHostedOrProductionEnv()).toBe(true);

    delete process.env.VERCEL;
    process.env.VERCEL_ENV = "preview";
    expect(isHostedOrProductionEnv()).toBe(true);
  });

  it("isDevBypassAuthEnabled returns false on VERCEL=1 or VERCEL_ENV=preview even when PATHFIT_DEV_BYPASS_AUTH=1", async () => {
    const { isDevBypassAuthEnabled } = await import("../lib/env");
    process.env.PATHFIT_DEV_BYPASS_AUTH = "1";

    setNodeEnv("development");
    process.env.VERCEL = "1";
    expect(isDevBypassAuthEnabled()).toBe(false);

    delete process.env.VERCEL;
    process.env.VERCEL_ENV = "preview";
    expect(isDevBypassAuthEnabled()).toBe(false);
  });

  it("verifyOwnerSession returns null when ALLOWED_OWNER_EMAIL is unset even in local dev", async () => {
    const { client, db } = await createPgliteDb();
    try {
      setDbOverrideForTests(db);
      setNodeEnv("development");
      process.env.BETTER_AUTH_SECRET = STRONG_AUTH_SECRET;
      process.env.BETTER_AUTH_URL = "http://localhost:3000";
      process.env.PATHFIT_DEV_BYPASS_AUTH = "0";

      const { getAuth, resetAuthForTests, verifyOwnerSession } = await import(
        "../lib/auth"
      );
      resetAuthForTests();

      const auth = getAuth();
      const api = auth.api as unknown as {
        getSession: (args: unknown) => Promise<unknown>;
      };
      vi.spyOn(api, "getSession").mockResolvedValue({
        user: {
          id: "u-1",
          email: "intruder@example.com",
          name: "Intruder",
        },
        session: { id: "s-1" },
      });

      expect(await verifyOwnerSession(new Headers())).toBeNull();
    } finally {
      await client.close();
    }
  });

  it("getAuth throws when BETTER_AUTH_SECRET is unset or < 32 chars in hosted/prod env", async () => {
    const { client, db } = await createPgliteDb();
    try {
      setDbOverrideForTests(db);
      const { getAuth, resetAuthForTests } = await import("../lib/auth");

      // Unset secret in production
      resetAuthForTests();
      setNodeEnv("production");
      process.env.ALLOWED_OWNER_EMAIL = "owner@example.com";
      delete process.env.BETTER_AUTH_SECRET;
      expect(() => getAuth()).toThrow();

      // Short secret on VERCEL=1 preview
      resetAuthForTests();
      setNodeEnv("development");
      process.env.VERCEL = "1";
      process.env.BETTER_AUTH_SECRET = "too-short-secret-12345";
      expect(() => getAuth()).toThrow();
    } finally {
      await client.close();
    }
  });

  it("Better Auth enforces user.update.before email lock and hardened cookie attributes", async () => {
    const { client, db } = await createPgliteDb();
    try {
      setDbOverrideForTests(db);
      setNodeEnv("production");
      process.env.VERCEL = "1";
      process.env.ALLOWED_OWNER_EMAIL = "owner@example.com";
      process.env.BETTER_AUTH_SECRET = STRONG_AUTH_SECRET;
      process.env.BETTER_AUTH_URL = "https://pathfit.vercel.app";

      const { getAuth, resetAuthForTests } = await import("../lib/auth");
      resetAuthForTests();
      const options = getAuth().options as {
        databaseHooks?: {
          user?: {
            update?: {
              before?: (user: { email?: string }) => Promise<unknown>;
            };
          };
        };
        advanced?: {
          useSecureCookies?: boolean;
          defaultCookieAttributes?: {
            httpOnly?: boolean;
            sameSite?: string;
          };
        };
      };

      expect(typeof options.databaseHooks?.user?.update?.before).toBe(
        "function"
      );
      await expect(
        options.databaseHooks!.user!.update!.before!({
          email: "attacker@evil.com",
        })
      ).rejects.toThrow();

      expect(options.advanced?.useSecureCookies).toBe(true);
      expect(options.advanced?.defaultCookieAttributes?.httpOnly).toBe(true);
      expect(options.advanced?.defaultCookieAttributes?.sameSite).toBe("lax");
    } finally {
      await client.close();
    }
  });
});

describe("2. Internal secret strength", () => {
  it("rejects < 16-char secrets even on exact match, rejects missing/mismatched, accepts >= 16-char match", async () => {
    const { isInternalSecretValid } = await import("../lib/auth");

    // Missing configured secret
    delete process.env.PATHFIT_INTERNAL_SECRET;
    expect(
      isInternalSecretValid(
        new Request("https://pathfit.vercel.app/api/garmin/sync", {
          headers: { "x-pathfit-internal-secret": STRONG_INTERNAL_SECRET },
        })
      )
    ).toBe(false);

    // Weak < 16-char secret must fail even when header matches verbatim
    process.env.PATHFIT_INTERNAL_SECRET = "short-12345";
    expect(
      isInternalSecretValid(
        new Request("https://pathfit.vercel.app/api/garmin/sync", {
          headers: { "x-pathfit-internal-secret": "short-12345" },
        })
      )
    ).toBe(false);

    // Strong secret: mismatch fails, missing fails, exact match passes
    process.env.PATHFIT_INTERNAL_SECRET = STRONG_INTERNAL_SECRET;
    expect(
      isInternalSecretValid(
        new Request("https://pathfit.vercel.app/api/garmin/sync")
      )
    ).toBe(false);
    expect(
      isInternalSecretValid(
        new Request("https://pathfit.vercel.app/api/garmin/sync", {
          headers: { "x-pathfit-internal-secret": "wrong-secret-0123456789" },
        })
      )
    ).toBe(false);
    expect(
      isInternalSecretValid(
        new Request("https://pathfit.vercel.app/api/garmin/sync", {
          headers: { "x-pathfit-internal-secret": STRONG_INTERNAL_SECRET },
        })
      )
    ).toBe(true);
  });
});

describe("3. Crypto hardening (lib/crypto.ts)", () => {
  it("rejects non-RFC4648 base64 junk in key, iv, ciphertext, and authTag", async () => {
    const { decryptJson, parseEncryptionKey } = await import("../lib/crypto");

    expect(() =>
      parseEncryptionKey(`${VECTOR_KEY_B64}!@#$`)
    ).toThrow();
    expect(() =>
      parseEncryptionKey(`  ${VECTOR_KEY_B64.slice(0, 40)}!@#=`)
    ).toThrow();

    expect(() =>
      decryptJson(
        {
          ciphertext: `${VECTOR_CIPHERTEXT_B64}!@#$`,
          iv: VECTOR_IV_B64,
          authTag: VECTOR_AUTH_TAG_B64,
        },
        VECTOR_KEY_B64
      )
    ).toThrow();

    expect(() =>
      decryptJson(
        {
          ciphertext: VECTOR_CIPHERTEXT_B64,
          iv: `${VECTOR_IV_B64} \n`,
          authTag: VECTOR_AUTH_TAG_B64,
        },
        VECTOR_KEY_B64
      )
    ).toThrow();

    expect(() =>
      decryptJson(
        {
          ciphertext: VECTOR_CIPHERTEXT_B64,
          iv: VECTOR_IV_B64,
          authTag: `${VECTOR_AUTH_TAG_B64}!@#`,
        },
        VECTOR_KEY_B64
      )
    ).toThrow();
  });

  it("rejects all-zero 32-byte key", async () => {
    const { parseEncryptionKey } = await import("../lib/crypto");
    expect(() => parseEncryptionKey("0".repeat(64))).toThrow();
    expect(() =>
      parseEncryptionKey(Buffer.alloc(32, 0).toString("base64"))
    ).toThrow();
  });

  it("rejects truncated authTag, wrong IV length, and encryptJson(undefined)", async () => {
    const { decryptJson, encryptJson } = await import("../lib/crypto");

    expect(() =>
      decryptJson(
        {
          ciphertext: VECTOR_CIPHERTEXT_B64,
          iv: VECTOR_IV_B64,
          authTag: Buffer.alloc(12, 1).toString("base64"),
        },
        VECTOR_KEY_B64
      )
    ).toThrow();

    expect(() =>
      encryptJson({ ok: true }, VECTOR_KEY_B64, Buffer.alloc(16, 1))
    ).toThrow();

    expect(() => encryptJson(undefined, VECTOR_KEY_B64)).toThrow();
  });
});

describe("4. Garmin client hardening (lib/garmin-client.ts + PGlite)", () => {
  it("rejects forged/undecryptable rotatedEncryptedTokens without overwriting existing credentials", async () => {
    const { client, db } = await createPgliteDb();
    try {
      process.env.GARMIN_TOKEN_ENCRYPTION_KEY = VECTOR_KEY_B64;
      const { encryptJson } = await import("../lib/crypto");
      const { ingestGarminPayload } = await import("../lib/garmin-client");

      const validEncrypted = encryptJson(
        { di_token: "valid-initial-token" },
        VECTOR_KEY_B64
      );
      await db.insert(schema.garminCredentials).values({
        id: 1,
        encryptedTokens: validEncrypted.ciphertext,
        iv: validEncrypted.iv,
        authTag: validEncrypted.authTag,
        garminEmail: "owner@example.com",
      });

      const forgedTag = randomBytes(16).toString("base64");
      await expect(
        ingestGarminPayload(db, {
          localDate: "2026-12-20",
          rotatedEncryptedTokens: {
            ciphertext: VECTOR_CIPHERTEXT_B64,
            iv: VECTOR_IV_B64,
            authTag: forgedTag,
          },
        })
      ).rejects.toThrow();

      const [cred] = await db
        .select()
        .from(schema.garminCredentials)
        .where(eq(schema.garminCredentials.id, 1));
      expect(cred.encryptedTokens).toBe(validEncrypted.ciphertext);
      expect(cred.iv).toBe(validEncrypted.iv);
      expect(cred.authTag).toBe(validEncrypted.authTag);
    } finally {
      await client.close();
    }
  });

  it("refuses outbound fetch when PATHFIT_INTERNAL_SECRET is missing or < 16 chars", async () => {
    const { client, db } = await createPgliteDb();
    try {
      await db.insert(schema.garminCredentials).values({
        id: 1,
        encryptedTokens: VECTOR_CIPHERTEXT_B64,
        iv: VECTOR_IV_B64,
        authTag: VECTOR_AUTH_TAG_B64,
      });

      process.env.GARMIN_SERVICE_URL = "https://garmin.internal";
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));

      const { syncGarminDaily } = await import("../lib/garmin-client");

      delete process.env.PATHFIT_INTERNAL_SECRET;
      const missingRes = await syncGarminDaily(db);
      expect(missingRes.status).toBe("error");
      expect(fetchSpy).not.toHaveBeenCalled();

      process.env.PATHFIT_INTERNAL_SECRET = "too-short";
      const weakRes = await syncGarminDaily(db);
      expect(weakRes.status).toBe("error");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it("refuses non-http/https GARMIN_SERVICE_URL such as file:///etc/passwd", async () => {
    const { client, db } = await createPgliteDb();
    try {
      await db.insert(schema.garminCredentials).values({
        id: 1,
        encryptedTokens: VECTOR_CIPHERTEXT_B64,
        iv: VECTOR_IV_B64,
        authTag: VECTOR_AUTH_TAG_B64,
      });

      process.env.PATHFIT_INTERNAL_SECRET = STRONG_INTERNAL_SECRET;
      process.env.GARMIN_SERVICE_URL = "file:///etc/passwd";
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("ok", { status: 200 }));

      const { syncGarminDaily } = await import("../lib/garmin-client");
      const result = await syncGarminDaily(db);
      expect(result.status).toBe("error");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });
});

describe("5. Security utilities (lib/security.ts)", () => {
  it("sanitizeRedirectPath blocks open redirects and disallowed paths while allowing / and /s/:id", async () => {
    const { sanitizeRedirectPath } = await import("../lib/security");

    for (const bad of [
      "//evil.com",
      "/\\evil.com",
      "/%09/evil.com",
      "https://evil.com",
      "javascript:alert(1)",
      "/a\r\nb",
      "/settings",
      "/api/dashboard",
    ]) {
      expect(sanitizeRedirectPath(bad), `expected ${bad} to be sanitized`).toBe(
        "/"
      );
    }

    expect(sanitizeRedirectPath("/")).toBe("/");
    expect(sanitizeRedirectPath("/s/sess-abc-123")).toBe("/s/sess-abc-123");
  });

  it("verifySameOriginRequest blocks cross-site Sec-Fetch-Site and foreign Origin", async () => {
    const { verifySameOriginRequest } = await import("../lib/security");

    expect(
      verifySameOriginRequest(
        new Request("https://pathfit.vercel.app/api/sessions", {
          method: "POST",
          headers: { "sec-fetch-site": "cross-site" },
        })
      )
    ).toBe(false);

    expect(
      verifySameOriginRequest(
        new Request("https://pathfit.vercel.app/api/sessions", {
          method: "POST",
          headers: { origin: "https://evil.com" },
        })
      )
    ).toBe(false);

    expect(
      verifySameOriginRequest(
        new Request("https://pathfit.vercel.app/api/sessions", {
          method: "POST",
          headers: {
            origin: "https://pathfit.vercel.app",
            "sec-fetch-site": "same-origin",
          },
        })
      )
    ).toBe(true);
  });

  it("validates YouTube video IDs, YouTube channel IDs, and session IDs", async () => {
    const {
      isValidSessionId,
      isValidYouTubeChannelId,
      isValidYouTubeVideoId,
    } = await import("../lib/security");

    expect(isValidYouTubeVideoId("c0VxUFHdYzs")).toBe(true);
    expect(isValidYouTubeVideoId("../evil")).toBe(false);
    expect(isValidYouTubeVideoId("too-short")).toBe(false);

    expect(isValidYouTubeChannelId("UCpis3RcTw6t47XO0R_KY4WQ")).toBe(true);
    expect(isValidYouTubeChannelId("not-a-channel")).toBe(false);

    expect(isValidSessionId("sess-abc-123")).toBe(true);
    expect(isValidSessionId("sess/../admin")).toBe(false);
  });
});

describe("6. Telegram channel hardening (agent/channels/telegram.ts)", () => {
  it("authorizeTelegramMessage strictly verifies owner private DM and rejects bots/groups/mismatches", async () => {
    const mod = (await import("../agent/channels/telegram")) as Record<
      string,
      unknown
    >;
    expect(typeof mod.authorizeTelegramMessage).toBe("function");
    const authorizeTelegramMessage = mod.authorizeTelegramMessage as (
      msg: unknown
    ) => boolean;

    const validMsg = {
      chat: { id: 123456789, type: "private" },
      from: { id: 123456789, isBot: false },
    };

    delete process.env.TELEGRAM_ALLOWED_USER_ID;
    expect(authorizeTelegramMessage(validMsg)).toBe(false);

    process.env.TELEGRAM_ALLOWED_USER_ID = "123456789";
    expect(
      authorizeTelegramMessage({
        chat: { id: -999, type: "group" },
        from: { id: 123456789, isBot: false },
      })
    ).toBe(false);
    expect(
      authorizeTelegramMessage({
        chat: { id: 123456789, type: "private" },
        from: { id: 123456789, isBot: true },
      })
    ).toBe(false);
    expect(
      authorizeTelegramMessage({
        chat: { id: 123456789, type: "private" },
        from: { id: 987654321, isBot: false },
      })
    ).toBe(false);
    // Mismatched chat.id even when from.id matches
    expect(
      authorizeTelegramMessage({
        chat: { id: 555555555, type: "private" },
        from: { id: 123456789, isBot: false },
      })
    ).toBe(false);

    expect(authorizeTelegramMessage(validMsg)).toBe(true);
  });

  it("authorizeTelegramCallbackQuery rejects non-owner caller and disables arbitrary uploads", async () => {
    const mod = (await import("../agent/channels/telegram")) as Record<
      string,
      unknown
    >;
    expect(typeof mod.authorizeTelegramCallbackQuery).toBe("function");
    const authorizeTelegramCallbackQuery =
      mod.authorizeTelegramCallbackQuery as (query: unknown) => boolean;

    process.env.TELEGRAM_ALLOWED_USER_ID = "123456789";
    expect(
      authorizeTelegramCallbackQuery({
        from: { id: 999999, isBot: false },
        message: { chat: { id: 123456789, type: "private" } },
      })
    ).toBe(false);
    expect(
      authorizeTelegramCallbackQuery({
        from: { id: 123456789, isBot: false },
        message: { chat: { id: 123456789, type: "private" } },
      })
    ).toBe(true);

    // eve@1.21.0 consumes `uploadPolicy` internally rather than exposing it on the returned handle.
    const telegramSource = readFileSync(
      path.resolve(process.cwd(), "agent/channels/telegram.ts"),
      "utf8"
    );
    expect(telegramSource).toMatch(
      /telegramChannel\(\{[\s\S]*?\buploadPolicy\s*:\s*["']disabled["']/
    );
  });
});

describe("7. Next.js proxy preview bypass guard", () => {
  it("refuses PATHFIT_DEV_BYPASS_AUTH=1 on VERCEL=1 or VERCEL_ENV=preview and redirects to /sign-in", async () => {
    const { proxy } = await import("../apps/web/src/proxy");
    setNodeEnv("development");
    process.env.PATHFIT_DEV_BYPASS_AUTH = "1";

    for (const envPatch of [{ VERCEL: "1" }, { VERCEL_ENV: "preview" }]) {
      delete process.env.VERCEL;
      delete process.env.VERCEL_ENV;
      Object.assign(process.env, envPatch);

      const rootRes = proxy(new NextRequest("https://preview.vercel.app/"));
      expect(rootRes.status).toBe(307);
      expect(rootRes.headers.get("location")).toContain("/sign-in");

      const sessRes = proxy(
        new NextRequest("https://preview.vercel.app/s/sess-1")
      );
      expect(sessRes.status).toBe(307);
      expect(sessRes.headers.get("location")).toContain("/sign-in");
    }
  });
});

type RouteHandler = (
  request: Request,
  context?: { params: Promise<{ id: string }> }
) => Promise<Response>;

interface ApiRouteModule {
  GET: RouteHandler;
  POST: RouteHandler;
  PATCH: RouteHandler;
}

async function loadApiRoute(relPath: string): Promise<ApiRouteModule> {
  const mod = (await import(
    `../apps/web/src/app/api/${relPath}/route`
  )) as ApiRouteModule;
  return mod;
}

describe("8. Next.js API route handlers", () => {
  it("returns 401 with Cache-Control: no-store on all unauthenticated protected API routes", async () => {
    setNodeEnv("production");
    process.env.ALLOWED_OWNER_EMAIL = "owner@example.com";
    process.env.BETTER_AUTH_SECRET = STRONG_AUTH_SECRET;
    process.env.PATHFIT_INTERNAL_SECRET = STRONG_INTERNAL_SECRET;

    const dashboardRoute = await loadApiRoute("dashboard");
    const sessionsRoute = await loadApiRoute("sessions");
    const sessionIdRoute = await loadApiRoute("sessions/[id]");
    const debriefRoute = await loadApiRoute("sessions/[id]/debrief");
    const stateRoute = await loadApiRoute("state");
    const garminSyncRoute = await loadApiRoute("garmin/sync");
    const garminTokensRoute = await loadApiRoute("garmin/tokens");

    const responses = await Promise.all([
      dashboardRoute.GET(new Request("https://pathfit.vercel.app/api/dashboard")),
      sessionsRoute.POST(
        new Request("https://pathfit.vercel.app/api/sessions", {
          method: "POST",
          body: JSON.stringify({}),
        })
      ),
      sessionIdRoute.GET(
        new Request("https://pathfit.vercel.app/api/sessions/sess-1"),
        { params: Promise.resolve({ id: "sess-1" }) }
      ),
      sessionIdRoute.PATCH(
        new Request("https://pathfit.vercel.app/api/sessions/sess-1", {
          method: "PATCH",
          body: JSON.stringify({ status: "completed" }),
        }),
        { params: Promise.resolve({ id: "sess-1" }) }
      ),
      debriefRoute.POST(
        new Request("https://pathfit.vercel.app/api/sessions/sess-1/debrief", {
          method: "POST",
          body: JSON.stringify({ rpe: 6 }),
        }),
        { params: Promise.resolve({ id: "sess-1" }) }
      ),
      stateRoute.PATCH(
        new Request("https://pathfit.vercel.app/api/state", {
          method: "PATCH",
          body: JSON.stringify({ rampModeEnabled: false }),
        })
      ),
      garminSyncRoute.POST(
        new Request("https://pathfit.vercel.app/api/garmin/sync", {
          method: "POST",
          body: JSON.stringify({}),
        })
      ),
      garminTokensRoute.POST(
        new Request("https://pathfit.vercel.app/api/garmin/tokens", {
          method: "POST",
          body: JSON.stringify({ rawTokenDump: "abc" }),
        })
      ),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control") ?? "").toContain("no-store");
    }
  });

  it("blocks cross-origin POST/PATCH mutations with 403 even with owner session", async () => {
    setNodeEnv("development");
    process.env.PATHFIT_DEV_BYPASS_AUTH = "1";
    process.env.ALLOWED_OWNER_EMAIL = "owner@example.com";

    const sessionsRoute = await loadApiRoute("sessions");
    const stateRoute = await loadApiRoute("state");

    const foreignOriginRes = await sessionsRoute.POST(
      new Request("https://pathfit.vercel.app/api/sessions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.com",
        },
        body: JSON.stringify({ skillUsed: "streak-saver" }),
      })
    );
    expect(foreignOriginRes.status).toBe(403);

    const crossSiteRes = await stateRoute.PATCH(
      new Request("https://pathfit.vercel.app/api/state", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ rampModeEnabled: false }),
      })
    );
    expect(crossSiteRes.status).toBe(403);
  });

  it("returns generic 500 without leaking DB connection strings or credentials on internal error", async () => {
    setNodeEnv("development");
    process.env.PATHFIT_DEV_BYPASS_AUTH = "1";
    process.env.ALLOWED_OWNER_EMAIL = "owner@example.com";
    process.env.DATABASE_URL = "postgres://placeholder:unused@localhost/pathfit";
    setDbOverrideForTests(
      makeThrowingDb("postgres://secret:pass@db.internal/db")
    );

    const dashboardRoute = await loadApiRoute("dashboard");
    const res = await dashboardRoute.GET(
      new Request("https://pathfit.vercel.app/api/dashboard")
    );
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).not.toContain("postgres://");
    expect(body).not.toContain("secret:pass");
  });

  it("rejects > 200 activities on POST /api/garmin/sync with 413 or 400", async () => {
    process.env.PATHFIT_INTERNAL_SECRET = STRONG_INTERNAL_SECRET;
    process.env.DATABASE_URL = "postgres://placeholder:unused@localhost/pathfit";
    const garminSyncRoute = await loadApiRoute("garmin/sync");

    const activities = Array.from({ length: 205 }, (_, i) => ({
      garminActivityId: `g-${i}`,
      localDate: "2026-12-20",
      category: "cardio",
      durationSec: 600,
    }));

    const res = await garminSyncRoute.POST(
      new Request("https://pathfit.vercel.app/api/garmin/sync", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pathfit-internal-secret": STRONG_INTERNAL_SECRET,
        },
        body: JSON.stringify({ activities }),
      })
    );
    expect([400, 413]).toContain(res.status);
  });

  it("rejects invalid YouTube channel ID in PATCH /api/state with 400", async () => {
    setNodeEnv("development");
    process.env.PATHFIT_DEV_BYPASS_AUTH = "1";
    process.env.ALLOWED_OWNER_EMAIL = "owner@example.com";

    const stateRoute = await loadApiRoute("state");
    const res = await stateRoute.PATCH(
      new Request("https://pathfit.vercel.app/api/state", {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: "https://pathfit.vercel.app",
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({
          addChannel: {
            channelId: "not-a-channel",
            channelName: "Bad Channel",
            defaultBucket: "strength",
          },
        }),
      })
    );
    expect(res.status).toBe(400);
  });
});

describe("9. Security headers & CSP (apps/web/next.config.ts)", () => {
  it("configures strict CSP, security headers, and no-store cache headers on protected/API paths", async () => {
    const configMod = await import("../apps/web/next.config");
    const nextConfig = configMod.default;
    expect(typeof nextConfig.headers).toBe("function");

    const rules = await nextConfig.headers!();
    const headerMap = (sourcePattern: string) => {
      const matched = rules.filter((r) => r.source === sourcePattern);
      const map = new Map<string, string>();
      for (const rule of matched) {
        for (const h of rule.headers) {
          map.set(h.key.toLowerCase(), h.value);
        }
      }
      return map;
    };

    const allHeaders = new Map<string, string>();
    for (const rule of rules) {
      for (const h of rule.headers) {
        const key = h.key.toLowerCase();
        if (!allHeaders.has(key)) {
          allHeaders.set(key, h.value);
        }
      }
    }

    const csp = allHeaders.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("youtube-nocookie.com");

    expect(allHeaders.get("x-content-type-options")).toBe("nosniff");
    expect(allHeaders.get("x-frame-options")).toBe("DENY");
    expect(allHeaders.get("referrer-policy")).toBeTruthy();
    expect(allHeaders.get("permissions-policy")).toBeTruthy();
    expect(allHeaders.get("strict-transport-security")).toBeTruthy();

    for (const protectedSource of ["/", "/s/:path*", "/api/:path*"]) {
      const cache =
        headerMap(protectedSource).get("cache-control") ?? "";
      expect(cache, `missing no-store on ${protectedSource}`).toContain(
        "no-store"
      );
    }
  });
});

describe("10. Zero credential/token leakage", () => {
  it("never exposes encrypted Garmin tokens, email, or internal secrets in getDashboardSummary()", async () => {
    const { client, db } = await createPgliteDb();
    try {
      process.env.PATHFIT_INTERNAL_SECRET = STRONG_INTERNAL_SECRET;
      process.env.BETTER_AUTH_SECRET = STRONG_AUTH_SECRET;
      process.env.GARMIN_TOKEN_ENCRYPTION_KEY = VECTOR_KEY_B64;

      await db.insert(schema.garminCredentials).values({
        id: 1,
        encryptedTokens: "SUPER_SECRET_CIPHERTEXT_BLOB",
        iv: VECTOR_IV_B64,
        authTag: "SUPER_SECRET_AUTH_TAG",
        garminEmail: "private-garmin@example.com",
      });

      const { getDashboardSummary } = await import("../lib/session-service");
      const summary = await getDashboardSummary(db);
      const serialized = JSON.stringify(summary);

      expect(serialized).not.toContain("encryptedTokens");
      expect(serialized).not.toContain("SUPER_SECRET_CIPHERTEXT_BLOB");
      expect(serialized).not.toContain("authTag");
      expect(serialized).not.toContain("SUPER_SECRET_AUTH_TAG");
      expect(serialized).not.toContain("garminEmail");
      expect(serialized).not.toContain("private-garmin@example.com");
      expect(serialized).not.toContain(STRONG_INTERNAL_SECRET);
      expect(serialized).not.toContain(STRONG_AUTH_SECRET);
    } finally {
      await client.close();
    }
  });
});
