import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { initDatabaseSchema } from "../db";
import * as schema from "../db/schema";
import { seedDatabase } from "../db/seed";
import {
  buildAppBaseUrl,
  chooseServePort,
  parseLaunchdPlistEnv,
  parseTailscaleServeStatusJson,
  parseTailscaleStatusJson,
  renderLaunchdPlist,
  selectOllamaModelMatch,
} from "../lib/mac-ops";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "..");

describe("Mac mini ops helpers, plist renderer & doctor CLI", () => {
  const tempDirs: string[] = [];
  let mockServer: http.Server | null = null;

  afterEach(async () => {
    if (mockServer) {
      const serverToClose = mockServer;
      mockServer = null;
      await new Promise<void>((resolve) => serverToClose.close(() => resolve()));
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses tailscale status --json into normalized DNS, IPv4, and owner login", () => {
    const sample = JSON.stringify({
      BackendState: "Running",
      Self: {
        DNSName: "Node-01.Tail1234.ts.net.",
        TailscaleIPs: ["fd7a:115c:a1e0::1", "100.88.12.34"],
        UserID: 42,
      },
      User: {
        "42": {
          LoginName: "Owner@Example.com",
        },
      },
    });

    const parsed = parseTailscaleStatusJson(sample);
    expect(parsed).toEqual({
      backendState: "Running",
      running: true,
      dnsName: "node-01.tail1234.ts.net",
      ipv4: "100.88.12.34",
      ownerLogin: "owner@example.com",
    });

    expect(parseTailscaleStatusJson("{not json")).toBeNull();
  });

  it("detects Tailscale Serve port 443 conflicts, Funnel, and PathFit URLs", () => {
    const occupied = parseTailscaleServeStatusJson(
      JSON.stringify({
        AllowFunnel: { "node-01.tail1234.ts.net:443": false },
        TCP: { "11434": { TCPForward: "127.0.0.1:11434" } },
        Web: {
          "node-01.tail1234.ts.net:443": {
            Handlers: {
              "/": { Proxy: "http://127.0.0.1:11434" },
            },
          },
        },
      })
    );

    expect(occupied.funnelEnabled).toBe(false);
    expect(occupied.port443OccupiedByOther).toBe(true);
    expect(occupied.port443Proxy).toBe("http://127.0.0.1:11434");
    expect(occupied.tcp11434Forwarded).toBe(true);
    expect(chooseServePort(occupied)).toBe(8443);
    expect(buildAppBaseUrl("node-01.tail1234.ts.net", 8443)).toBe(
      "https://node-01.tail1234.ts.net:8443"
    );

    const free = parseTailscaleServeStatusJson(
      JSON.stringify({
        Web: {
          "node-01.tail1234.ts.net:443": {
            Handlers: {
              "/": { Proxy: "http://127.0.0.1:3000" },
            },
          },
        },
      })
    );
    expect(free.port443OccupiedByOther).toBe(false);
    expect(free.pathfitUrls).toEqual(["https://node-01.tail1234.ts.net"]);
    expect(chooseServePort(free)).toBe(443);
    expect(buildAppBaseUrl("node-01.tail1234.ts.net", 443)).toBe(
      "https://node-01.tail1234.ts.net"
    );

    const funnel = parseTailscaleServeStatusJson(
      JSON.stringify({
        AllowFunnel: { "node-01.tail1234.ts.net:443": true },
      })
    );
    expect(funnel.funnelEnabled).toBe(true);
  });

  it("matches installed Ollama models including implicit :latest tags", () => {
    expect(
      selectOllamaModelMatch(["qwen3.5:9b", "llama3.2:latest"], "qwen3.5:9b")
    ).toEqual({
      matched: true,
      exactName: "qwen3.5:9b",
      suggestions: ["qwen3.5:9b", "llama3.2:latest"],
    });

    expect(
      selectOllamaModelMatch(["llama3.2:latest"], "llama3.2")
    ).toEqual({
      matched: true,
      exactName: "llama3.2:latest",
      suggestions: ["llama3.2:latest"],
    });

    expect(
      selectOllamaModelMatch(["gemma3:12b"], "qwen3.5:9b")
    ).toEqual({
      matched: false,
      exactName: null,
      suggestions: ["gemma3:12b"],
    });
  });

  it("renders launchd web & tick plists with XML escaping, custom node PATH, and zero placeholders", () => {
    const webTemplate = fs.readFileSync(
      path.join(REPO_ROOT, "ops", "launchd", "com.pathfit.web.plist"),
      "utf8"
    );
    const tickTemplate = fs.readFileSync(
      path.join(REPO_ROOT, "ops", "launchd", "com.pathfit.tick.plist"),
      "utf8"
    );

    const values = {
      homeDir: "/Users/owner",
      repoDir: "/Users/owner/workout",
      nodeBin: "/Users/owner/.nvm/versions/node/v22.14.0/bin/node",
      ownerEmail: "owner@example.com",
      appBaseUrl: "https://node-01.tail1234.ts.net:8443",
      timeZone: "America/Los_Angeles",
      dbPath: "/Users/owner/Library/Application Support/PathFit/pathfit.db",
      llmMode: "ollama" as const,
      ollamaBaseUrl: "http://127.0.0.1:11434",
      ollamaModel: "llama3.2:latest",
      notifierMode: "none" as const,
      garminKeyExpiresAt: "",
    };

    const renderedWeb = renderLaunchdPlist(webTemplate, values);
    const renderedTick = renderLaunchdPlist(tickTemplate, values);

    for (const rendered of [renderedWeb, renderedTick]) {
      expect(rendered).not.toMatch(/__[A-Z_]+__/);
      expect(rendered).toContain(values.nodeBin);
      const env = parseLaunchdPlistEnv(rendered);
      expect(env.PATH).toContain("/Users/owner/.nvm/versions/node/v22.14.0/bin");
      expect(env.PATHFIT_TZ).toBe("America/Los_Angeles");
      expect(env.OLLAMA_MODEL).toBe("llama3.2:latest");
      expect(env.PATHFIT_NOTIFIER).toBe("none");
      expect(env.PATHFIT_LLM_MODE).toBe("ollama");
    }

    const webEnv = parseLaunchdPlistEnv(renderedWeb);
    expect(webEnv.APP_BASE_URL).toBe("https://node-01.tail1234.ts.net:8443");
    expect(webEnv.PATHFIT_OWNER_EMAIL).toBe("owner@example.com");
    expect(renderedWeb).toContain("<string>127.0.0.1</string>");
  });

  it("renders plists via scripts/render-launchd-plists.ts CLI", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pathfit-plist-"));
    tempDirs.push(tmp);

    execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "node_modules/tsx/dist/cli.mjs"),
        path.join(REPO_ROOT, "scripts/render-launchd-plists.ts"),
        "--home-dir",
        "/Users/owner",
        "--repo-dir",
        REPO_ROOT,
        "--node-bin",
        process.execPath,
        "--owner-email",
        "owner@example.com",
        "--app-base-url",
        "https://node-01.tail1234.ts.net",
        "--tz",
        "America/Los_Angeles",
        "--db-path",
        "/Users/owner/Library/Application Support/PathFit/pathfit.db",
        "--llm-mode",
        "ollama",
        "--ollama-model",
        "qwen3.5:9b",
        "--notifier",
        "none",
        "--out-dir",
        tmp,
      ],
      { encoding: "utf8" }
    );

    const webPlist = fs.readFileSync(
      path.join(tmp, "com.pathfit.web.plist"),
      "utf8"
    );
    const tickPlist = fs.readFileSync(
      path.join(tmp, "com.pathfit.tick.plist"),
      "utf8"
    );
    expect(webPlist).not.toMatch(/__[A-Z_]+__/);
    expect(tickPlist).not.toMatch(/__[A-Z_]+__/);
    expect(parseLaunchdPlistEnv(webPlist).APP_BASE_URL).toBe(
      "https://node-01.tail1234.ts.net"
    );
  });

  it("runs scripts/doctor.ts cleanly against a seeded DB and mock loopback Ollama", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pathfit-doctor-"));
    tempDirs.push(tmp);
    const dbPath = path.join(tmp, "pathfit.db");

    const sqlite = new Database(dbPath);
    initDatabaseSchema(sqlite);
    const db = drizzle(sqlite, { schema });
    await seedDatabase(db);
    sqlite.close();
    fs.chmodSync(dbPath, 0o600);

    mockServer = http.createServer((req, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "qwen3.5:9b" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      mockServer!.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (mockServer.address() as AddressInfo).port;

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        path.join(REPO_ROOT, "node_modules/tsx/dist/cli.mjs"),
        path.join(REPO_ROOT, "scripts/doctor.ts"),
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATHFIT_DB_PATH: dbPath,
          PATHFIT_OWNER_EMAIL: "owner@example.com",
          PATHFIT_LLM_MODE: "ollama",
          OLLAMA_BASE_URL: `http://127.0.0.1:${port}`,
          OLLAMA_MODEL: "qwen3.5:9b",
          PATHFIT_NOTIFIER: "none",
        },
      }
    );

    expect(stdout).toContain("[OK]   Node.js:");
    expect(stdout).toContain("[OK]   SQLite database: Integrity ok");
    expect(stdout).toContain('[OK]   Local Ollama: Reachable at');
    expect(stdout).toContain('model "qwen3.5:9b" installed');
  });
});
