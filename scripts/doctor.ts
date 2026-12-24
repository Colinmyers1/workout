import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { generateCoachReply } from "../lib/coach-llm";
import { KEYCHAIN_SERVICES, readSecret } from "../lib/keychain";
import {
  parseLaunchdPlistEnv,
  parseTailscaleServeStatusJson,
  parseTailscaleStatusJson,
  selectOllamaModelMatch,
  type TailscaleServeSummary,
  type TailscaleStatusSummary,
} from "../lib/mac-ops";
import { isLoopbackUrl } from "../lib/security";

type CheckStatus = "ok" | "warn" | "fail" | "info";

interface CheckResult {
  status: CheckStatus;
  name: string;
  detail: string;
  fix?: string;
}

const TAILSCALE_CANDIDATE_PATHS = [
  "tailscale",
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
];

function findTailscaleBinary(): string | null {
  for (const candidate of TAILSCALE_CANDIDATE_PATHS) {
    if (candidate.includes("/")) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    } else {
      try {
        const resolved = execFileSync("/usr/bin/which", [candidate], {
          encoding: "utf8",
          timeout: 2000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (resolved) {
          return resolved;
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}

function runCommandSafe(
  bin: string,
  args: string[],
  timeoutMs = 5000
): { ok: boolean; stdout: string } {
  try {
    const stdout = execFileSync(bin, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

function loadInstalledLaunchdEnv(): {
  plistPath: string;
  exists: boolean;
  env: Record<string, string>;
} {
  const plistPath = path.join(
    os.homedir(),
    "Library",
    "LaunchAgents",
    "com.pathfit.web.plist"
  );
  if (!fs.existsSync(plistPath)) {
    return { plistPath, exists: false, env: {} };
  }
  try {
    const xml = fs.readFileSync(plistPath, "utf8");
    return { plistPath, exists: true, env: parseLaunchdPlistEnv(xml) };
  } catch {
    return { plistPath, exists: true, env: {} };
  }
}

function resolveEnvValue(
  key: string,
  plistEnv: Record<string, string>,
  fallback: string
): string {
  const direct = process.env[key]?.trim();
  if (direct) return direct;
  const fromPlist = plistEnv[key]?.trim();
  if (fromPlist && !fromPlist.includes("__")) return fromPlist;
  return fallback;
}

async function probeOllamaTags(
  baseUrl: string
): Promise<{ ok: true; models: string[] } | { ok: false; reason: string }> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/api/tags`, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      return { ok: false, reason: `HTTP ${res.status}` };
    }
    const json = (await res.json()) as {
      models?: Array<{ name?: unknown; model?: unknown }>;
    };
    const models = Array.isArray(json?.models)
      ? json.models
          .map((m) =>
            typeof m?.name === "string"
              ? m.name
              : typeof m?.model === "string"
                ? m.model
                : ""
          )
          .filter((name) => name.length > 0)
      : [];
    return { ok: true, models };
  } catch (err) {
    const code =
      err &&
      typeof err === "object" &&
      "cause" in err &&
      err.cause &&
      typeof err.cause === "object" &&
      "code" in err.cause &&
      typeof err.cause.code === "string"
        ? err.cause.code
        : err instanceof Error
          ? err.name
          : "unreachable";
    return { ok: false, reason: code };
  }
}

function formatStatusBadge(status: CheckStatus): string {
  switch (status) {
    case "ok":
      return "[OK]  ";
    case "warn":
      return "[WARN]";
    case "fail":
      return "[FAIL]";
    case "info":
      return "[INFO]";
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const runLlmTest = args.has("--test-llm");
  const repoRoot = path.resolve(import.meta.dirname, "..");

  const results: CheckResult[] = [];
  const launchdInfo = loadInstalledLaunchdEnv();

  const ownerEmail = resolveEnvValue("PATHFIT_OWNER_EMAIL", launchdInfo.env, "");
  const appBaseUrl = resolveEnvValue(
    "APP_BASE_URL",
    launchdInfo.env,
    "http://127.0.0.1:3000"
  );
  const timeZone = resolveEnvValue(
    "PATHFIT_TZ",
    launchdInfo.env,
    "America/New_York"
  );
  const dbPath = resolveEnvValue(
    "PATHFIT_DB_PATH",
    launchdInfo.env,
    path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "PathFit",
      "pathfit.db"
    )
  );
  const llmMode = resolveEnvValue(
    "PATHFIT_LLM_MODE",
    launchdInfo.env,
    "ollama"
  ).toLowerCase();
  const ollamaBaseUrl = resolveEnvValue(
    "OLLAMA_BASE_URL",
    launchdInfo.env,
    "http://127.0.0.1:11434"
  );
  const ollamaModel = resolveEnvValue(
    "OLLAMA_MODEL",
    launchdInfo.env,
    "qwen3.5:9b"
  );
  const notifierMode = resolveEnvValue(
    "PATHFIT_NOTIFIER",
    launchdInfo.env,
    "none"
  ).toLowerCase();

  console.log("PathFit Doctor");
  console.log("==============");
  if (launchdInfo.exists) {
    console.log(`Config source: process.env + ${launchdInfo.plistPath}`);
  } else {
    console.log("Config source: process.env + defaults (no launchd plist installed yet)");
  }
  console.log(`Timezone:      ${timeZone}`);
  console.log(`App URL:       ${appBaseUrl}`);
  console.log("");

  // 1. Node version
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  if (nodeMajor >= 22) {
    results.push({
      status: "ok",
      name: "Node.js",
      detail: `v${process.versions.node} (>= 22 required)`,
    });
  } else {
    results.push({
      status: "fail",
      name: "Node.js",
      detail: `v${process.versions.node} found, but Node.js 22+ is required`,
      fix: "Install Node.js 22+ (e.g. `brew install node@22`) and re-run `./ops/setup-mac.sh`.",
    });
  }

  // 2. Production Next.js build
  const buildIdPath = path.join(repoRoot, "apps", "web", ".next", "BUILD_ID");
  if (fs.existsSync(buildIdPath)) {
    results.push({
      status: "ok",
      name: "Production build",
      detail: "apps/web/.next/BUILD_ID present",
    });
  } else {
    results.push({
      status: "warn",
      name: "Production build",
      detail: "Production Next.js build not found yet",
      fix: `Run \`APP_BASE_URL="${appBaseUrl}" npm run build\` or \`./ops/setup-mac.sh\`.`,
    });
  }

  // 3. SQLite database (read-only check)
  if (!fs.existsSync(dbPath)) {
    results.push({
      status: "fail",
      name: "SQLite database",
      detail: `Not found at ${dbPath}`,
      fix: `Run \`PATHFIT_DB_PATH="${dbPath}" npm run seed\` or \`./ops/setup-mac.sh\`.`,
    });
  } else {
    try {
      const stat = fs.statSync(dbPath);
      const modeOctal = (stat.mode & 0o777).toString(8).padStart(3, "0");
      const sqlite = new Database(dbPath, { readonly: true });
      try {
        const integrity = sqlite.pragma("integrity_check", { simple: true });
        const videoCountRow = sqlite
          .prepare("SELECT COUNT(*) AS cnt FROM videos")
          .get() as { cnt: number } | undefined;
        const videoCount = videoCountRow?.cnt ?? 0;

        if (integrity !== "ok") {
          results.push({
            status: "fail",
            name: "SQLite database",
            detail: `Integrity check failed at ${dbPath}`,
            fix: "Restore from your latest encrypted backup before starting PathFit.",
          });
        } else if (videoCount === 0) {
          results.push({
            status: "warn",
            name: "SQLite database",
            detail: `Readable at ${dbPath} (mode ${modeOctal}), but 0 videos seeded`,
            fix: `Run \`PATHFIT_DB_PATH="${dbPath}" npm run seed\`.`,
          });
        } else if (modeOctal !== "600") {
          results.push({
            status: "warn",
            name: "SQLite database",
            detail: `Integrity ok (${videoCount} videos), but permissions are ${modeOctal} (expected 600)`,
            fix: `Run \`chmod 600 "${dbPath}"\`.`,
          });
        } else {
          results.push({
            status: "ok",
            name: "SQLite database",
            detail: `Integrity ok, ${videoCount} videos seeded, mode 600`,
          });
        }
      } finally {
        sqlite.close();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.name : "ReadError";
      results.push({
        status: "fail",
        name: "SQLite database",
        detail: `Could not open ${dbPath} (${msg})`,
        fix: `Check permissions and run \`PATHFIT_DB_PATH="${dbPath}" npm run seed\`.`,
      });
    }
  }

  // 4. Tailscale + Tailscale Serve
  const tailscaleBin = findTailscaleBinary();
  let tsStatus: TailscaleStatusSummary | null = null;
  let tsServe: TailscaleServeSummary | null = null;

  if (!tailscaleBin) {
    results.push({
      status: "warn",
      name: "Tailscale CLI",
      detail: "tailscale binary not found on PATH or in /Applications/Tailscale.app",
      fix: "Install Tailscale or link its CLI, then re-run `npm run doctor`.",
    });
  } else {
    const statusCmd = runCommandSafe(tailscaleBin, ["status", "--json"]);
    tsStatus = statusCmd.ok ? parseTailscaleStatusJson(statusCmd.stdout) : null;

    if (!tsStatus || !tsStatus.running) {
      results.push({
        status: "fail",
        name: "Tailscale daemon",
        detail: `Not running (state: ${tsStatus?.backendState ?? "unreachable"})`,
        fix: "Open Tailscale on your Mac mini and make sure it is connected.",
      });
    } else {
      const ownerNote =
        ownerEmail && tsStatus.ownerLogin
          ? ownerEmail.toLowerCase() === tsStatus.ownerLogin.toLowerCase()
            ? "owner email matches Tailscale login"
            : `PATHFIT_OWNER_EMAIL does not match Tailscale login (${tsStatus.ownerLogin})`
          : ownerEmail
            ? "PATHFIT_OWNER_EMAIL configured"
            : "PATHFIT_OWNER_EMAIL not configured";

      const emailMismatch = Boolean(
        ownerEmail &&
          tsStatus.ownerLogin &&
          ownerEmail.toLowerCase() !== tsStatus.ownerLogin.toLowerCase()
      );

      results.push({
        status: emailMismatch || !ownerEmail ? "warn" : "ok",
        name: "Tailscale daemon",
        detail: `Running (${tsStatus.dnsName ?? "no DNS name"}, IPv4 ${tsStatus.ipv4 ?? "unknown"}; ${ownerNote})`,
        ...(emailMismatch || !ownerEmail
          ? {
              fix: `Re-run \`./ops/setup-mac.sh\` so PATHFIT_OWNER_EMAIL matches your Tailscale login (${tsStatus.ownerLogin ?? "your Tailscale account"}).`,
            }
          : {}),
      });
    }

    const serveCmd = runCommandSafe(tailscaleBin, ["serve", "status", "--json"]);
    if (serveCmd.ok) {
      tsServe = parseTailscaleServeStatusJson(serveCmd.stdout);
      if (tsServe.funnelEnabled) {
        results.push({
          status: "fail",
          name: "Tailscale Serve",
          detail: "Funnel is ENABLED — PathFit must stay tailnet-only!",
          fix: "Disable Funnel immediately (`tailscale funnel off`) and use `tailscale serve --bg http://127.0.0.1:3000`.",
        });
      } else if (tsServe.pathfitUrls.length > 0) {
        const matchesAppBase = tsServe.pathfitUrls.some(
          (u) => u.toLowerCase() === appBaseUrl.replace(/\/+$/, "").toLowerCase()
        );
        results.push({
          status: matchesAppBase ? "ok" : "warn",
          name: "Tailscale Serve",
          detail: `Tailnet-only HTTPS active at ${tsServe.pathfitUrls.join(", ")}${
            matchesAppBase ? "" : ` (APP_BASE_URL is ${appBaseUrl})`
          }`,
          ...(!matchesAppBase
            ? {
                fix: "Update APP_BASE_URL in your launchd plist (or re-run `./ops/setup-mac.sh`) so CSRF/Host checks match the Tailscale Serve URL.",
              }
            : {}),
        });
      } else {
        results.push({
          status: "warn",
          name: "Tailscale Serve",
          detail: tsServe.port443OccupiedByOther
            ? `Not serving PathFit yet (port 443 is already used by ${tsServe.port443Proxy ?? "another service"})`
            : "Not serving PathFit (127.0.0.1:3000) yet",
          fix: tsServe.port443OccupiedByOther
            ? "Run `./ops/setup-mac.sh` to serve PathFit on HTTPS port 8443 without touching port 443."
            : "Run `tailscale serve --bg http://127.0.0.1:3000` (or `./ops/setup-mac.sh`).",
        });
      }
    }
  }

  // 5. Ollama + Reins coexistence check
  if (llmMode !== "ollama") {
    results.push({
      status: "info",
      name: "Local Ollama",
      detail: "PATHFIT_LLM_MODE=none (deterministic Stoic coach only)",
    });
  } else if (!isLoopbackUrl(ollamaBaseUrl)) {
    results.push({
      status: "fail",
      name: "Local Ollama",
      detail: `OLLAMA_BASE_URL (${ollamaBaseUrl}) is not loopback — PathFit rejects non-loopback Ollama URLs`,
      fix: "Set OLLAMA_BASE_URL=http://127.0.0.1:11434 (keep Reins connecting over Tailscale IP:11434).",
    });
  } else {
    const loopbackProbe = await probeOllamaTags(ollamaBaseUrl);
    if (loopbackProbe.ok) {
      const match = selectOllamaModelMatch(loopbackProbe.models, ollamaModel);
      if (match.matched) {
        results.push({
          status: "ok",
          name: "Local Ollama",
          detail: `Reachable at ${ollamaBaseUrl}; model "${match.exactName}" installed (${loopbackProbe.models.length} total model${loopbackProbe.models.length === 1 ? "" : "s"})`,
        });

        if (runLlmTest) {
          process.env.PATHFIT_LLM_MODE = "ollama";
          process.env.OLLAMA_BASE_URL = ollamaBaseUrl;
          process.env.OLLAMA_MODEL = match.exactName ?? ollamaModel;
          const reply = await generateCoachReply({
            systemPrompt: "Respond with exactly two words: PathFit ready.",
            messages: [{ role: "user", content: "Status check." }],
            timeoutMs: 30_000,
          });
          if (reply.ok) {
            results.push({
              status: "ok",
              name: "Ollama live reply",
              detail: `Responded cleanly via "${process.env.OLLAMA_MODEL}"`,
            });
          } else {
            results.push({
              status: "warn",
              name: "Ollama live reply",
              detail: `Inference check returned fallback (${reply.errorCode ?? "unknown"})`,
              fix: `Try \`ollama run ${process.env.OLLAMA_MODEL} "hello"\` to verify the model loads in RAM.`,
            });
          }
        }
      } else {
        const installedHint =
          match.suggestions.length > 0
            ? `Installed: ${match.suggestions.slice(0, 6).join(", ")}`
            : "No models pulled yet";
        results.push({
          status: "warn",
          name: "Local Ollama",
          detail: `Reachable at ${ollamaBaseUrl}, but configured model "${ollamaModel}" is not installed (${installedHint})`,
          fix:
            match.suggestions.length > 0
              ? `Either run \`ollama pull ${ollamaModel}\` OR re-run \`./ops/setup-mac.sh\` to select an already-installed model like "${match.suggestions[0]}".`
              : `Run \`ollama pull ${ollamaModel}\`.`,
        });
      }
    } else {
      // Check if Ollama is bound strictly to Tailscale IP (common with Reins!)
      let tailscaleOnlyDetected = false;
      let tailscaleModels: string[] = [];
      if (tsStatus?.ipv4) {
        const tsProbe = await probeOllamaTags(`http://${tsStatus.ipv4}:11434`);
        if (tsProbe.ok) {
          tailscaleOnlyDetected = true;
          tailscaleModels = tsProbe.models;
        }
      }

      if (tailscaleOnlyDetected && tsStatus?.ipv4) {
        const modelSummary =
          tailscaleModels.length > 0
            ? ` (models: ${tailscaleModels.slice(0, 5).join(", ")})`
            : "";
        results.push({
          status: "warn",
          name: "Local Ollama (Reins conflict)",
          detail: `Ollama is listening on Tailscale IP ${tsStatus.ipv4}:11434${modelSummary} for Reins, but NOT on 127.0.0.1:11434 (PathFit requires loopback). PathFit will still work using deterministic fallback until fixed.`,
          fix:
            `Two Reins-safe options:\n` +
            `    Option 1 (strictest — keeps Reins on ${tsStatus.ipv4}:11434 unchanged):\n` +
            `      Set Ollama to listen on 127.0.0.1:11434, then run:\n` +
            `      tailscale serve --bg --tcp 11434 tcp://127.0.0.1:11434\n` +
            `    Option 2 (simplest):\n` +
            `      Bind Ollama to 0.0.0.0:11434 (\`launchctl setenv OLLAMA_HOST "0.0.0.0:11434"\` and restart Ollama) with macOS Firewall enabled.`,
        });
      } else {
        results.push({
          status: "warn",
          name: "Local Ollama",
          detail: `Not reachable at ${ollamaBaseUrl} (${loopbackProbe.reason}). PathFit will still work cleanly in deterministic Stoic fallback mode.`,
          fix: "Start Ollama on your Mac mini (ensure it listens on 127.0.0.1:11434 or 0.0.0.0:11434 so both PathFit and Reins can reach it).",
        });
      }
    }
  }

  // 6. Local PathFit web server & loopback binding
  let serverListening = false;
  try {
    const checkHeaders: Record<string, string> = {
      Accept: "application/json",
    };
    if (ownerEmail) {
      checkHeaders["Tailscale-User-Login"] = ownerEmail;
    }
    const res = await fetch("http://127.0.0.1:3000/api/dashboard", {
      method: "GET",
      headers: checkHeaders,
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    serverListening = true;
    if (res.status === 200) {
      results.push({
        status: "ok",
        name: "PathFit web server",
        detail: "Listening on 127.0.0.1:3000 and /api/dashboard returned HTTP 200",
      });
    } else if (res.status === 401 || res.status === 403) {
      results.push({
        status: ownerEmail ? "warn" : "ok",
        name: "PathFit web server",
        detail: `Listening on 127.0.0.1:3000 (auth guard active: HTTP ${res.status})`,
        ...(ownerEmail
          ? {
              fix: "Verify PATHFIT_OWNER_EMAIL in ~/Library/LaunchAgents/com.pathfit.web.plist matches your Tailscale login.",
            }
          : {}),
      });
    } else {
      results.push({
        status: "warn",
        name: "PathFit web server",
        detail: `Listening on 127.0.0.1:3000, but /api/dashboard returned HTTP ${res.status}`,
        fix: "Check ~/Library/Logs/PathFit/web.err.log for details.",
      });
    }
  } catch {
    results.push({
      status: "warn",
      name: "PathFit web server",
      detail: "Not listening on 127.0.0.1:3000 yet",
      fix: "Run `./ops/setup-mac.sh` to install and start com.pathfit.web via launchd (or `npm run dev` for local dev).",
    });
  }

  if (serverListening && process.platform === "darwin") {
    const lsofCmd = runCommandSafe("lsof", [
      "-nP",
      "-iTCP:3000",
      "-sTCP:LISTEN",
    ]);
    if (lsofCmd.ok) {
      const wildcardBind = /(?:\*|0\.0\.0\.0|\[::\]):3000/.test(lsofCmd.stdout);
      if (wildcardBind) {
        results.push({
          status: "fail",
          name: "Loopback binding",
          detail: "Port 3000 is bound to a non-loopback wildcard interface!",
          fix: "Restart PathFit strictly with `-H 127.0.0.1 -p 3000` (via com.pathfit.web.plist).",
        });
      } else {
        results.push({
          status: "ok",
          name: "Loopback binding",
          detail: "Port 3000 is bound strictly to 127.0.0.1 (LAN spoofing blocked)",
        });
      }
    }
  }

  // 7. Optional integrations (never fail setup)
  const hasGarmin = Boolean(
    readSecret({
      envVar: "GARMIN_PERSONAL_API_KEY",
      keychainService: KEYCHAIN_SERVICES.garminKey,
    })
  );
  const hasVapidPublic = Boolean(
    readSecret({
      envVar: "VAPID_PUBLIC_KEY",
      keychainService: KEYCHAIN_SERVICES.vapidPublic,
    })
  );
  const hasVapidPrivate = Boolean(
    readSecret({
      envVar: "VAPID_PRIVATE_KEY",
      keychainService: KEYCHAIN_SERVICES.vapidPrivate,
    })
  );
  const hasYouTube = Boolean(
    readSecret({
      envVar: "YOUTUBE_API_KEY",
      keychainService: KEYCHAIN_SERVICES.youtubeKey,
    })
  );

  results.push({
    status: "info",
    name: "Optional integrations",
    detail: [
      `Garmin=${hasGarmin ? "configured" : "not set"}`,
      `WebPush=${notifierMode === "webpush" && hasVapidPublic && hasVapidPrivate ? "configured" : notifierMode}`,
      `YouTubeRefresh=${hasYouTube ? "configured" : "starter catalog only"}`,
    ].join(" | "),
  });

  // Print summary
  let failCount = 0;
  let warnCount = 0;
  for (const item of results) {
    if (item.status === "fail") failCount += 1;
    if (item.status === "warn") warnCount += 1;
    console.log(`${formatStatusBadge(item.status)} ${item.name}: ${item.detail}`);
    if (item.fix) {
      console.log(`       Fix: ${item.fix}`);
    }
  }

  console.log("");
  if (failCount === 0 && warnCount === 0) {
    console.log("All PathFit checks passed.");
  } else if (failCount === 0) {
    console.log(
      `Ready with ${warnCount} warning${warnCount === 1 ? "" : "s"} (see fixes above).`
    );
  } else {
    console.log(
      `${failCount} failure${failCount === 1 ? "" : "s"} and ${warnCount} warning${warnCount === 1 ? "" : "s"} found.`
    );
    process.exitCode = 1;
  }
}

main().catch((err) => {
  const errName = err instanceof Error ? err.name : "UnknownError";
  console.error(`PathFit doctor failed (${errName})`);
  process.exit(1);
});
