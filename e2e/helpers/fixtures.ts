import path from "node:path";
import webpush from "web-push";
import { openE2eDb, type E2eDbHandle } from "./db.js";
import { createTempDir, TeardownRegistry } from "./env.js";
import { createHttpClient, type HttpClient } from "./http.js";
import {
  createGarminMockServer,
  createOllamaMockServer,
  createWebPushMockServer,
  createYouTubeMockServer,
  type GarminMockServer,
  type OllamaMockServer,
  type WebPushMockServer,
  type YouTubeMockServer,
} from "./mocks.js";
import {
  startPathFitServer,
  type RunningPathFitServer,
  type StartServerOptions,
} from "./server.js";

export interface IsolatedAppContext {
  tempDir: string;
  dbPath: string;
  db: E2eDbHandle;
  teardown: TeardownRegistry;
  server: RunningPathFitServer;
  client: HttpClient;
  garminMock?: GarminMockServer;
  youtubeMock?: YouTubeMockServer;
  ollamaMock?: OllamaMockServer;
  webPushMock?: WebPushMockServer;
  vapidKeys?: { publicKey: string; privateKey: string };
}

export interface CreateIsolatedAppOptions {
  seedCatalog?: boolean;
  appStateOverrides?: Record<string, unknown>;
  withGarminMock?: boolean;
  withYouTubeMock?: boolean;
  withOllamaMock?: boolean;
  withWebPushMock?: boolean;
  serverOptions?: Omit<StartServerOptions, "dbPath" | "teardown">;
}

export async function createIsolatedApp(
  opts: CreateIsolatedAppOptions = {},
): Promise<IsolatedAppContext> {
  const teardown = new TeardownRegistry();
  const tempDir = createTempDir("pathfit-e2e-", teardown);
  const dbPath = path.join(tempDir, "pathfit.db");

  const db = openE2eDb(dbPath, { initSchema: true, ensureAppState: true });
  teardown.register(() => db.close());

  if (opts.seedCatalog !== false) {
    db.seedMinimalCatalog();
  }
  if (opts.appStateOverrides) {
    db.ensureAppState(opts.appStateOverrides);
  }

  let garminMock: GarminMockServer | undefined;
  let youtubeMock: YouTubeMockServer | undefined;
  let ollamaMock: OllamaMockServer | undefined;
  let webPushMock: WebPushMockServer | undefined;
  let vapidKeys: { publicKey: string; privateKey: string } | undefined;

  if (opts.withGarminMock) {
    garminMock = await createGarminMockServer(teardown);
  }
  if (opts.withYouTubeMock) {
    youtubeMock = await createYouTubeMockServer(teardown);
  }
  if (opts.withOllamaMock) {
    ollamaMock = await createOllamaMockServer(teardown);
  }
  if (opts.withWebPushMock) {
    webPushMock = await createWebPushMockServer(path.join(tempDir, "certs"), teardown);
    vapidKeys = webpush.generateVAPIDKeys();
  }

  const server = await startPathFitServer({
    dbPath,
    teardown,
    garminApiBaseUrl: garminMock?.baseUrl,
    youtubeApiBaseUrl: youtubeMock?.baseUrl,
    ollamaBaseUrl: ollamaMock?.baseUrl,
    llmMode: ollamaMock ? "ollama" : opts.serverOptions?.llmMode ?? "none",
    notifier: webPushMock ? "webpush" : opts.serverOptions?.notifier ?? "none",
    vapidPublicKey: vapidKeys?.publicKey,
    vapidPrivateKey: vapidKeys?.privateKey,
    vapidSubject: vapidKeys ? "mailto:owner@example.com" : undefined,
    nodeExtraCaCerts: webPushMock?.certPath,
    ...opts.serverOptions,
  });

  const client = createHttpClient(
    server.baseUrl,
    opts.serverOptions?.ownerEmail === undefined ? undefined : opts.serverOptions.ownerEmail,
  );

  return {
    tempDir,
    dbPath,
    db,
    teardown,
    server,
    client,
    garminMock,
    youtubeMock,
    ollamaMock,
    webPushMock,
    vapidKeys,
  };
}
