import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { TEST_GARMIN_API_KEY, TEST_YOUTUBE_API_KEY } from "./constants.js";
import type { TeardownRegistry } from "./env.js";

export interface CapturedMockRequest {
  method: string;
  url: string;
  pathname: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
}

export type MockFault =
  | "none"
  | "401"
  | "403"
  | "404"
  | "410"
  | "429"
  | "500"
  | "302_redirect"
  | "oversized"
  | "timeout"
  | "malformed_json";

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseUrl(req: http.IncomingMessage): {
  pathname: string;
  query: Record<string, string>;
} {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const query: Record<string, string> = {};
  url.searchParams.forEach((v, k) => {
    query[k] = v;
  });
  return { pathname: url.pathname, query };
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function applyFault(
  fault: MockFault,
  res: http.ServerResponse,
  options: { timeoutMs?: number; quotaExceeded?: boolean } = {},
): Promise<boolean> {
  if (fault === "none") return false;
  if (fault === "timeout") {
    await new Promise((r) => setTimeout(r, options.timeoutMs ?? 20_000));
    if (!res.writableEnded) {
      sendJson(res, 504, { error: "mock_timeout" });
    }
    return true;
  }
  if (fault === "302_redirect") {
    res.writeHead(302, { Location: "https://evil.example.com/steal" });
    res.end();
    return true;
  }
  if (fault === "oversized") {
    const big = Buffer.alloc(1_200_000, "x");
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": big.byteLength,
    });
    res.end(big);
    return true;
  }
  if (fault === "malformed_json") {
    const bad = "{not-valid-json";
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(bad),
    });
    res.end(bad);
    return true;
  }
  if (fault === "403" && options.quotaExceeded) {
    sendJson(res, 403, {
      error: {
        code: 403,
        errors: [{ reason: "quotaExceeded", message: "The request cannot be completed because you have exceeded your quota." }],
      },
    });
    return true;
  }
  const code = Number(fault);
  sendJson(res, Number.isFinite(code) ? code : 500, { error: `mock_fault_${fault}` });
  return true;
}

// ============================================================================
// 1. Garmin Connect Personal API Loopback Mock
// ============================================================================

export interface GarminMockActivity {
  activityId: string | number;
  activityName?: string;
  activityType?: { typeKey: string };
  startTimeLocal?: string;
  startTimeGMT?: string;
  duration?: number;
  averageHR?: number;
  calories?: number;
}

export interface GarminMockState {
  expectedApiKey: string;
  issuedJwt: string;
  tokenFault: MockFault;
  hrvFault: MockFault;
  activitiesFault: MockFault;
  weightFault: MockFault;
  maxmetFault: MockFault;
  summaryFault: MockFault;
  sleepFault: MockFault;
  sleepHours: number | null;
  hrvLastNight: number | null;
  hrvBaselineLow: number | null;
  hrvBaselineUpper: number | null;
  weightGrams: number | null;
  vo2Max: number | null;
  moderateIntensityMinutes: number | null;
  vigorousIntensityMinutes: number | null;
  restingHeartRate: number | null;
  activities: GarminMockActivity[];
}

export interface GarminMockServer {
  baseUrl: string;
  port: number;
  state: GarminMockState;
  requests: CapturedMockRequest[];
  reset(): void;
  close(): Promise<void>;
}

export async function createGarminMockServer(
  teardown?: TeardownRegistry,
): Promise<GarminMockServer> {
  const requests: CapturedMockRequest[] = [];
  const state: GarminMockState = {
    expectedApiKey: TEST_GARMIN_API_KEY,
    issuedJwt: "eyJhbGciOiJIUzI1NiJ9.mock-garmin-jwt.sig",
    tokenFault: "none",
    hrvFault: "none",
    activitiesFault: "none",
    weightFault: "none",
    maxmetFault: "none",
    summaryFault: "none",
    sleepFault: "none",
    sleepHours: 7.5,
    hrvLastNight: 52,
    hrvBaselineLow: 42,
    hrvBaselineUpper: 58,
    weightGrams: 83915, // 83915 / 453.59237 = 185.0 lbs
    vo2Max: 47.5,
    moderateIntensityMinutes: 45,
    vigorousIntensityMinutes: 20,
    restingHeartRate: 54,
    activities: [],
  };

  const server = http.createServer(async (req, res) => {
    const { pathname, query } = parseUrl(req);
    const bodyText = await readBody(req);
    requests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      pathname,
      query,
      headers: req.headers,
      bodyText,
    });

    if (
      pathname === "/personalapitoken-service/personal-api/personal-api-key/token" &&
      req.method === "POST"
    ) {
      if (await applyFault(state.tokenFault, res)) return;
      const auth = req.headers.authorization ?? "";
      if (auth !== `ApiKey ${state.expectedApiKey}`) {
        sendJson(res, 401, { error: "invalid_api_key" });
        return;
      }
      sendJson(res, 200, {
        access_token: state.issuedJwt,
        token_type: "Bearer",
        expires_in: 86400,
      });
      return;
    }

    const auth = req.headers.authorization ?? "";
    if (auth !== `Bearer ${state.issuedJwt}`) {
      sendJson(res, 401, { error: "invalid_bearer" });
      return;
    }

    if (pathname.startsWith("/hrv-service/")) {
      if (await applyFault(state.hrvFault, res)) return;
      if (state.hrvLastNight === null) {
        sendJson(res, 200, { hrvSummaries: [] });
        return;
      }
      sendJson(res, 200, {
        hrvSummaries: [
          {
            calendarDate: "2026-01-15",
            lastNightAvg: state.hrvLastNight,
            weeklyAvg: state.hrvLastNight,
            baseline: {
              balancedLow: state.hrvBaselineLow,
              balancedUpper: state.hrvBaselineUpper,
              markerValue:
                state.hrvBaselineLow !== null && state.hrvBaselineUpper !== null
                  ? (state.hrvBaselineLow + state.hrvBaselineUpper) / 2
                  : null,
            },
          },
        ],
      });
      return;
    }

    if (pathname.startsWith("/activitylist-service/")) {
      if (await applyFault(state.activitiesFault, res)) return;
      sendJson(res, 200, state.activities);
      return;
    }

    if (pathname.startsWith("/weight-service/")) {
      if (await applyFault(state.weightFault, res)) return;
      if (state.weightGrams === null) {
        sendJson(res, 200, { dateWeightList: [] });
        return;
      }
      sendJson(res, 200, {
        dateWeightList: [
          {
            samplePk: 1001,
            calendarDate: "2026-01-15",
            weight: state.weightGrams,
          },
        ],
      });
      return;
    }

    if (pathname.startsWith("/metrics-service/metrics/maxmet/")) {
      if (await applyFault(state.maxmetFault, res)) return;
      if (state.vo2Max === null) {
        sendJson(res, 200, []);
        return;
      }
      sendJson(res, 200, [
        {
          generic: {
            vo2MaxPreciseValue: state.vo2Max,
            vo2MaxValue: Math.round(state.vo2Max),
          },
        },
      ]);
      return;
    }

    if (pathname.startsWith("/usersummary-service/")) {
      if (await applyFault(state.summaryFault, res)) return;
      sendJson(res, 200, {
        calendarDate: query.calendarDate ?? "2026-01-15",
        moderateIntensityMinutes: state.moderateIntensityMinutes,
        vigorousIntensityMinutes: state.vigorousIntensityMinutes,
        restingHeartRate: state.restingHeartRate,
      });
      return;
    }

    if (pathname.includes("/sleep")) {
      if (await applyFault(state.sleepFault, res)) return;
      const sleepSec =
        state.sleepHours === null ? null : Math.round(state.sleepHours * 3600);
      sendJson(res, 200, {
        dailySleepDTO: {
          sleepTimeSeconds: sleepSec,
        },
        sleepTimeSeconds: sleepSec,
      });
      return;
    }

    sendJson(res, 404, { error: "unknown_garmin_mock_path", pathname });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const close = () =>
    new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  if (teardown) teardown.register(close);

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    state,
    requests,
    reset() {
      requests.length = 0;
      state.tokenFault = "none";
      state.hrvFault = "none";
      state.activitiesFault = "none";
      state.weightFault = "none";
      state.maxmetFault = "none";
      state.summaryFault = "none";
      state.sleepFault = "none";
    },
    close,
  };
}

// ============================================================================
// 2. YouTube Data API v3 Loopback Mock
// ============================================================================

export interface YouTubeMockChannel {
  channelId: string;
  title: string;
  uploadsPlaylistId: string;
  fault?: MockFault;
  videos: Array<{
    videoId: string;
    title: string;
    durationIso: string; // e.g. "PT15M"
  }>;
}

export interface YouTubeMockState {
  expectedApiKey: string;
  globalFault: MockFault;
  quotaExceededOnVideos: boolean;
  channels: YouTubeMockChannel[];
}

export interface YouTubeMockServer {
  baseUrl: string;
  port: number;
  state: YouTubeMockState;
  requests: CapturedMockRequest[];
  reset(): void;
  close(): Promise<void>;
}

export async function createYouTubeMockServer(
  teardown?: TeardownRegistry,
): Promise<YouTubeMockServer> {
  const requests: CapturedMockRequest[] = [];
  const state: YouTubeMockState = {
    expectedApiKey: TEST_YOUTUBE_API_KEY,
    globalFault: "none",
    quotaExceededOnVideos: false,
    channels: [
      {
        channelId: "UCWarmupTestChannel00001",
        title: "Warmup Coach",
        uploadsPlaylistId: "UUWarmup001",
        videos: [
          { videoId: "ytNewVid001", title: "10 Min Dynamic Flow", durationIso: "PT10M" },
          { videoId: "ytShort0002", title: "Too Short", durationIso: "PT3M59S" },
          { videoId: "ytTooLong03", title: "Too Long", durationIso: "PT65M1S" },
        ],
      },
    ],
  };

  const server = http.createServer(async (req, res) => {
    const { pathname, query } = parseUrl(req);
    const bodyText = await readBody(req);
    requests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      pathname,
      query,
      headers: req.headers,
      bodyText,
    });

    if (await applyFault(state.globalFault, res, { quotaExceeded: state.globalFault === "403" })) {
      return;
    }

    const headerKey = req.headers["x-goog-api-key"];
    if (headerKey !== state.expectedApiKey) {
      sendJson(res, 403, { error: { code: 403, message: "Forbidden" } });
      return;
    }

    if (pathname.endsWith("/youtube/v3/channels")) {
      const requestedIds = (query.id ?? "").split(",").filter(Boolean);
      const items = state.channels
        .filter((c) => requestedIds.includes(c.channelId) && c.fault !== "404")
        .map((c) => ({
          id: c.channelId,
          contentDetails: {
            relatedPlaylists: { uploads: c.uploadsPlaylistId },
          },
        }));
      sendJson(res, 200, { items });
      return;
    }

    if (pathname.endsWith("/youtube/v3/playlistItems")) {
      const ch = state.channels.find((c) => c.uploadsPlaylistId === query.playlistId);
      if (!ch) {
        sendJson(res, 404, { error: { code: 404, message: "Playlist not found" } });
        return;
      }
      if (ch.fault && (await applyFault(ch.fault, res))) return;
      sendJson(res, 200, {
        items: ch.videos.map((v) => ({ contentDetails: { videoId: v.videoId } })),
      });
      return;
    }

    if (pathname.endsWith("/youtube/v3/videos")) {
      if (state.quotaExceededOnVideos) {
        await applyFault("403", res, { quotaExceeded: true });
        return;
      }
      const requestedVideoIds = (query.id ?? "").split(",").filter(Boolean);
      const items: Array<Record<string, unknown>> = [];
      for (const ch of state.channels) {
        for (const v of ch.videos) {
          if (requestedVideoIds.includes(v.videoId)) {
            items.push({
              id: v.videoId,
              snippet: { title: v.title, channelTitle: ch.title },
              contentDetails: { duration: v.durationIso },
            });
          }
        }
      }
      sendJson(res, 200, { items });
      return;
    }

    sendJson(res, 404, { error: "unknown_youtube_mock_path", pathname });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const close = () =>
    new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  if (teardown) teardown.register(close);

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    state,
    requests,
    reset() {
      requests.length = 0;
      state.globalFault = "none";
      state.quotaExceededOnVideos = false;
    },
    close,
  };
}

// ============================================================================
// 3. Ollama Local LLM Loopback Mock
// ============================================================================

export interface OllamaMockState {
  fault: MockFault;
  responseText: string;
  customHandler: ((payload: Record<string, unknown>) => string | Record<string, unknown>) | null;
}

export interface OllamaMockServer {
  baseUrl: string;
  port: number;
  state: OllamaMockState;
  requests: CapturedMockRequest[];
  payloads: Array<Record<string, unknown>>;
  reset(): void;
  close(): Promise<void>;
}

export async function createOllamaMockServer(
  teardown?: TeardownRegistry,
): Promise<OllamaMockServer> {
  const requests: CapturedMockRequest[] = [];
  const payloads: Array<Record<string, unknown>> = [];
  const state: OllamaMockState = {
    fault: "none",
    responseText: "Steady work today. Begin when ready.",
    customHandler: null,
  };

  const server = http.createServer(async (req, res) => {
    const { pathname, query } = parseUrl(req);
    const bodyText = await readBody(req);
    requests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      pathname,
      query,
      headers: req.headers,
      bodyText,
    });

    if (bodyText) {
      try {
        payloads.push(JSON.parse(bodyText) as Record<string, unknown>);
      } catch {
        // leave unparsed
      }
    }

    if (await applyFault(state.fault, res, { timeoutMs: 28_000 })) return;

    if (pathname === "/api/chat" && req.method === "POST") {
      const parsed = payloads.at(-1) ?? {};
      const out = state.customHandler ? state.customHandler(parsed) : state.responseText;
      const content = typeof out === "string" ? out : JSON.stringify(out);
      sendJson(res, 200, {
        model: "qwen3.5:9b",
        message: { role: "assistant", content },
        done: true,
      });
      return;
    }

    sendJson(res, 404, { error: "unknown_ollama_mock_path", pathname });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  };
  if (teardown) teardown.register(close);

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    state,
    requests,
    payloads,
    reset() {
      requests.length = 0;
      payloads.length = 0;
      state.fault = "none";
      state.customHandler = null;
    },
    close,
  };
}

// ============================================================================
// 4. Web Push RFC 8291 HTTPS Loopback Mock (with real aes128gcm decryption!)
// ============================================================================

export interface TestPushDevice {
  endpoint: string;
  p256dh: string;
  auth: string;
  privateKey: Buffer;
  publicKey: Buffer;
  authSecret: Buffer;
}

export interface CapturedPushDelivery {
  pathname: string;
  statusSent: number;
  headers: http.IncomingHttpHeaders;
  rawCiphertext: Buffer;
  decryptedText: string | null;
  decryptedJson: Record<string, unknown> | null;
}

export interface WebPushMockServer {
  baseUrl: string;
  port: number;
  certPath: string;
  deliveries: CapturedPushDelivery[];
  createDeviceSubscription(devicePath?: string): TestPushDevice;
  setStatusForPath(devicePath: string, status: 201 | 404 | 410 | 500): void;
  reset(): void;
  close(): Promise<void>;
}

function decryptRfc8291Aes128Gcm(
  ciphertext: Buffer,
  uaPublic: Buffer,
  uaPrivate: Buffer,
  authSecret: Buffer,
): string {
  const salt = ciphertext.subarray(0, 16);
  const idLen = ciphertext.readUInt8(20);
  const asPublic = ciphertext.subarray(21, 21 + idLen);
  const encrypted = ciphertext.subarray(21 + idLen);
  const tag = encrypted.subarray(encrypted.length - 16);
  const data = encrypted.subarray(0, encrypted.length - 16);

  const ecdh = crypto.createECDH("prime256v1");
  ecdh.setPrivateKey(uaPrivate);
  const sharedSecret = ecdh.computeSecret(asPublic);

  const ikmInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    uaPublic,
    asPublic,
  ]);
  const ikm = Buffer.from(
    crypto.hkdfSync("sha256", sharedSecret, authSecret, ikmInfo, 32),
  );
  const cek = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: aes128gcm\0", "utf8"),
      16,
    ),
  );
  const nonce = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: nonce\0", "utf8"),
      12,
    ),
  );

  const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);

  // Strip RFC 8188 padding (0x02 delimiter followed by optional 0x00 bytes)
  let end = decrypted.length;
  while (end > 0 && decrypted[end - 1] === 0x00) {
    end -= 1;
  }
  if (end > 0 && decrypted[end - 1] === 0x02) {
    end -= 1;
  }
  return decrypted.subarray(0, end).toString("utf8");
}

function generateLoopbackTlsCert(certDir: string): {
  keyPem: string;
  certPem: string;
  certPath: string;
} {
  fs.mkdirSync(certDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(certDir, "push-mock.key.pem");
  const certPath = path.join(certDir, "push-mock.cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "2",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1,DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  return {
    keyPem: fs.readFileSync(keyPath, "utf8"),
    certPem: fs.readFileSync(certPath, "utf8"),
    certPath,
  };
}

export async function createWebPushMockServer(
  certDir: string,
  teardown?: TeardownRegistry,
): Promise<WebPushMockServer> {
  const { keyPem, certPem, certPath } = generateLoopbackTlsCert(certDir);
  const devices = new Map<string, TestPushDevice>();
  const statusByPath = new Map<string, 201 | 404 | 410 | 500>();
  const deliveries: CapturedPushDelivery[] = [];
  let baseUrl = "";

  const server = https.createServer({ key: keyPem, cert: certPem }, async (req, res) => {
    const { pathname } = parseUrl(req);
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawCiphertext = Buffer.concat(chunks);
    const statusSent = statusByPath.get(pathname) ?? 201;

    let decryptedText: string | null = null;
    let decryptedJson: Record<string, unknown> | null = null;
    const device = devices.get(pathname);
    if (device && rawCiphertext.length > 37) {
      try {
        decryptedText = decryptRfc8291Aes128Gcm(
          rawCiphertext,
          device.publicKey,
          device.privateKey,
          device.authSecret,
        );
        decryptedJson = JSON.parse(decryptedText) as Record<string, unknown>;
      } catch {
        // leave null if encrypted with different key
      }
    }

    deliveries.push({
      pathname,
      statusSent,
      headers: req.headers,
      rawCiphertext,
      decryptedText,
      decryptedJson,
    });

    res.writeHead(statusSent, { "Content-Length": "0" });
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  baseUrl = `https://127.0.0.1:${addr.port}`;

  const close = () =>
    new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  if (teardown) teardown.register(close);

  return {
    baseUrl,
    port: addr.port,
    certPath,
    deliveries,
    createDeviceSubscription(devicePath = "/push/device-1"): TestPushDevice {
      const normalized = devicePath.startsWith("/") ? devicePath : `/${devicePath}`;
      const ecdh = crypto.createECDH("prime256v1");
      const publicKey = ecdh.generateKeys();
      const privateKey = ecdh.getPrivateKey();
      const authSecret = crypto.randomBytes(16);
      const device: TestPushDevice = {
        endpoint: `${baseUrl}${normalized}`,
        p256dh: publicKey.toString("base64url"),
        auth: authSecret.toString("base64url"),
        privateKey,
        publicKey,
        authSecret,
      };
      devices.set(normalized, device);
      return device;
    },
    setStatusForPath(devicePath: string, status: 201 | 404 | 410 | 500) {
      const normalized = devicePath.startsWith("/") ? devicePath : `/${devicePath}`;
      statusByPath.set(normalized, status);
    },
    reset() {
      deliveries.length = 0;
      statusByPath.clear();
    },
    close,
  };
}
