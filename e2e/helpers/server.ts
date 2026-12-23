import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import path from "node:path";
import {
  OWNER_EMAIL,
  REPO_ROOT,
  TEST_GARMIN_API_KEY,
  TEST_YOUTUBE_API_KEY,
} from "./constants.js";
import { allocateEphemeralPort, type TeardownRegistry } from "./env.js";

export interface StartServerOptions {
  dbPath: string;
  ownerEmail?: string | null;
  appBaseUrl?: string;
  nodeEnv?: "production" | "development" | "test";
  devBypassAuth?: "0" | "1";
  llmMode?: "none" | "ollama" | "cloud";
  ollamaBaseUrl?: string;
  garminApiBaseUrl?: string;
  garminApiKey?: string | null;
  garminKeyExpiresAt?: string;
  youtubeApiBaseUrl?: string;
  youtubeApiKey?: string | null;
  notifier?: "none" | "webpush";
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  vapidSubject?: string;
  nodeExtraCaCerts?: string;
  extraEnv?: Record<string, string | undefined>;
  teardown?: TeardownRegistry;
}

export interface RunningPathFitServer {
  port: number;
  baseUrl: string;
  dbPath: string;
  stdout: () => string;
  stderr: () => string;
  stop(): Promise<void>;
}

async function waitForHttpReady(
  port: number,
  child: ChildProcess,
  getLogs: () => string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Next.js server exited prematurely with code ${child.exitCode}.\nLogs:\n${getLogs()}`,
      );
    }
    const ready = await new Promise<boolean>((resolve) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/dashboard",
          method: "GET",
          timeout: 1000,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode !== undefined);
        },
      );
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    });
    if (ready) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `Timed out waiting for Next.js server on 127.0.0.1:${port}.\nLogs:\n${getLogs()}`,
  );
}

export async function startPathFitServer(
  options: StartServerOptions,
): Promise<RunningPathFitServer> {
  const port = await allocateEphemeralPort("127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  const webDir = path.join(REPO_ROOT, "apps", "web");
  const nextBin = path.join(REPO_ROOT, "node_modules", ".bin", "next");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: options.nodeEnv ?? "production",
    PATHFIT_DB_PATH: options.dbPath,
    APP_BASE_URL: options.appBaseUrl ?? baseUrl,
    PATHFIT_TZ: "America/New_York",
    PATHFIT_DEV_BYPASS_AUTH: options.devBypassAuth ?? "0",
    PATHFIT_LLM_MODE: options.llmMode ?? "none",
    PATHFIT_NOTIFIER: options.notifier ?? "none",
  };

  if (options.ownerEmail === null) {
    delete env.PATHFIT_OWNER_EMAIL;
  } else {
    env.PATHFIT_OWNER_EMAIL = options.ownerEmail ?? OWNER_EMAIL;
  }

  if (options.ollamaBaseUrl) env.OLLAMA_BASE_URL = options.ollamaBaseUrl;
  if (options.garminApiBaseUrl) env.GARMIN_API_BASE_URL = options.garminApiBaseUrl;
  if (options.garminApiKey === null) {
    delete env.GARMIN_PERSONAL_API_KEY;
  } else {
    env.GARMIN_PERSONAL_API_KEY = options.garminApiKey ?? TEST_GARMIN_API_KEY;
  }
  if (options.garminKeyExpiresAt) env.GARMIN_KEY_EXPIRES_AT = options.garminKeyExpiresAt;

  if (options.youtubeApiBaseUrl) env.YOUTUBE_API_BASE_URL = options.youtubeApiBaseUrl;
  if (options.youtubeApiKey === null) {
    delete env.YOUTUBE_API_KEY;
  } else {
    env.YOUTUBE_API_KEY = options.youtubeApiKey ?? TEST_YOUTUBE_API_KEY;
  }

  if (options.vapidPublicKey) env.VAPID_PUBLIC_KEY = options.vapidPublicKey;
  if (options.vapidPrivateKey) env.VAPID_PRIVATE_KEY = options.vapidPrivateKey;
  if (options.vapidSubject) env.VAPID_SUBJECT = options.vapidSubject;
  if (options.nodeExtraCaCerts) env.NODE_EXTRA_CA_CERTS = options.nodeExtraCaCerts;

  if (options.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }

  const child = spawn(nextBin, ["start", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: webDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  child.stdout?.on("data", (c: Buffer) => outChunks.push(c));
  child.stderr?.on("data", (c: Buffer) => errChunks.push(c));

  const getStdout = () => Buffer.concat(outChunks).toString("utf8");
  const getStderr = () => Buffer.concat(errChunks).toString("utf8");
  const getLogs = () => `STDOUT:\n${getStdout()}\nSTDERR:\n${getStderr()}`;

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 3000);
      child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  };

  if (options.teardown) {
    options.teardown.register(stop);
  }

  try {
    await waitForHttpReady(port, child, getLogs);
  } catch (err) {
    await stop();
    throw err;
  }

  return {
    port,
    baseUrl,
    dbPath: options.dbPath,
    stdout: getStdout,
    stderr: getStderr,
    stop,
  };
}
