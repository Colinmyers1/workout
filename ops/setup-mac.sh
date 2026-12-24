#!/usr/bin/env bash
set -euo pipefail

# PathFit v1.0 — One-Command Mac mini Setup & Verification (Option A)
#
# Idempotently installs dependencies, builds PathFit, seeds SQLite outside the repo,
# installs launchd agents (com.pathfit.web + com.pathfit.tick), configures private
# Tailscale Serve HTTPS without disturbing Reins / Ollama on port 11434 or any
# existing port 443 service, and runs `npm run doctor`.
#
# Zero secrets are written into the repository or launchd plists.

NON_INTERACTIVE=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y|--non-interactive)
      NON_INTERACTIVE=1
      ;;
    --help|-h)
      echo "Usage: ./ops/setup-mac.sh [--yes]"
      echo "  --yes, -y   Accept all auto-detected defaults without prompting."
      exit 0
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This installer targets macOS (Apple Silicon Mac mini)." >&2
  echo "On Linux/dev machines, run: npm ci && npm run seed && npm run dev" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_DIR}"

echo "PathFit v1.0 — Mac mini Setup"
echo "============================="
echo "Repo: ${REPO_DIR}"
echo ""

# 1. Verify Node.js 22+
NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "Error: Node.js not found on PATH. Install Node.js 22+ (e.g. 'brew install node@22')." >&2
  exit 1
fi

NODE_MAJOR="$("${NODE_BIN}" -p "process.versions.node.split('.')[0]")"
if [[ "${NODE_MAJOR}" -lt 22 ]]; then
  echo "Error: Node.js v$("${NODE_BIN}" -v) found, but Node.js 22+ is required." >&2
  exit 1
fi
echo "Node.js: $("${NODE_BIN}" -v) (${NODE_BIN})"

# 2. Locate Tailscale CLI (supports Homebrew, /usr/local, and Tailscale.app)
TAILSCALE_BIN=""
for candidate in \
  "$(command -v tailscale 2>/dev/null || true)" \
  "/opt/homebrew/bin/tailscale" \
  "/usr/local/bin/tailscale" \
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale"; do
  if [[ -n "${candidate}" && -x "${candidate}" ]]; then
    TAILSCALE_BIN="${candidate}"
    break
  fi
done

if [[ -z "${TAILSCALE_BIN}" ]]; then
  echo "Error: Tailscale CLI not found." >&2
  echo "Install Tailscale on your Mac mini and sign in first, then re-run ./ops/setup-mac.sh." >&2
  exit 1
fi
echo "Tailscale CLI: ${TAILSCALE_BIN}"

TS_STATUS_JSON="$("${TAILSCALE_BIN}" status --json 2>/dev/null || true)"
if [[ -z "${TS_STATUS_JSON}" ]]; then
  echo "Error: Unable to read 'tailscale status --json'. Make sure Tailscale is running and connected." >&2
  exit 1
fi

# Parse Tailscale status using Node (no jq dependency)
TS_PARSED="$(TS_STATUS_JSON="${TS_STATUS_JSON}" "${NODE_BIN}" -e '
const raw = process.env.TS_STATUS_JSON || "";
try {
  const s = JSON.parse(raw);
  const state = s.BackendState || "Unknown";
  const dns = (s.Self && typeof s.Self.DNSName === "string") ? s.Self.DNSName.replace(/\.+$/, "").toLowerCase() : "";
  const ips = (s.Self && Array.isArray(s.Self.TailscaleIPs)) ? s.Self.TailscaleIPs : [];
  const ipv4 = ips.find((x) => typeof x === "string" && x.startsWith("100.")) || ips.find((x) => typeof x === "string" && /^\d+\.\d+\.\d+\.\d+$/.test(x)) || "";
  const uid = s.Self && s.Self.UserID !== undefined ? String(s.Self.UserID) : "";
  const login = (uid && s.User && s.User[uid] && typeof s.User[uid].LoginName === "string") ? s.User[uid].LoginName.trim().toLowerCase() : "";
  console.log([state, dns, ipv4, login].join("\t"));
} catch {
  console.log("Error\t\t\t");
}
')"

IFS=$'\t' read -r TS_STATE TS_DNS TS_IPV4 TS_LOGIN <<< "${TS_PARSED}"

if [[ "${TS_STATE}" != "Running" || -z "${TS_DNS}" ]]; then
  echo "Error: Tailscale state is '${TS_STATE}' (DNS: '${TS_DNS:-none}')." >&2
  echo "Connect Tailscale on this Mac mini and enable MagicDNS, then re-run ./ops/setup-mac.sh." >&2
  exit 1
fi

echo "Tailscale node: ${TS_DNS} (${TS_IPV4:-unknown IPv4})"

# Inspect existing Tailscale Serve config so we never overwrite another service on port 443
TS_SERVE_JSON="$("${TAILSCALE_BIN}" serve status --json 2>/dev/null || true)"
SERVE_PARSED="$(TS_SERVE_JSON="${TS_SERVE_JSON}" "${NODE_BIN}" -e '
const raw = process.env.TS_SERVE_JSON || "";
let port443Other = "0";
let port443Proxy = "";
let suggestedPort = "443";
let funnelOn = "0";
try {
  const s = raw.trim() ? JSON.parse(raw) : {};
  if (s.AllowFunnel && Object.values(s.AllowFunnel).some((v) => v === true)) {
    funnelOn = "1";
  }
  const occupied = new Set();
  const pathfitRe = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):3000(\/|$)/i;
  if (s.Web && typeof s.Web === "object") {
    for (const [hp, cfg] of Object.entries(s.Web)) {
      const m = /:(\d+)$/.exec(hp.trim());
      if (!m) continue;
      const port = Number(m[1]);
      const handlers = (cfg && cfg.Handlers) || {};
      const isPathfit = Object.values(handlers).some((h) => h && typeof h.Proxy === "string" && pathfitRe.test(h.Proxy.trim()));
      if (!isPathfit) {
        occupied.add(port);
        if (port === 443) {
          port443Other = "1";
          port443Proxy = (handlers["/"] && typeof handlers["/"].Proxy === "string") ? handlers["/"].Proxy : "another service";
        }
      }
    }
  }
  if (port443Other === "1") {
    for (const c of [8443, 9443, 4443, 8444]) {
      if (!occupied.has(c)) {
        suggestedPort = String(c);
        break;
      }
    }
  }
} catch {}
console.log([port443Other, port443Proxy, suggestedPort, funnelOn].join("\t"));
')"

IFS=$'\t' read -r PORT443_OTHER PORT443_PROXY SUGGESTED_PORT FUNNEL_ON <<< "${SERVE_PARSED}"

if [[ "${FUNNEL_ON}" == "1" ]]; then
  echo ""
  echo "WARNING: Tailscale Funnel is currently enabled on this machine!"
  echo "PathFit is designed to be tailnet-only. Please review 'tailscale serve status' and disable Funnel for PathFit."
fi

if [[ "${PORT443_OTHER}" == "1" ]]; then
  echo "Notice: Tailscale Serve port 443 is already used by ${PORT443_PROXY}."
  echo "PathFit will default to HTTPS port ${SUGGESTED_PORT} so your existing service stays untouched."
fi

# Detect local macOS IANA timezone
DEFAULT_TZ="America/New_York"
if [[ -L "/etc/localtime" ]]; then
  DETECTED_TZ="$(readlink /etc/localtime | sed 's|.*/zoneinfo/||' || true)"
  if [[ -n "${DETECTED_TZ}" ]]; then
    DEFAULT_TZ="${DETECTED_TZ}"
  fi
fi

# Helper for prompts with defaults
prompt_with_default() {
  local label="$1"
  local default_val="$2"
  local answer=""
  if [[ "${NON_INTERACTIVE}" == "1" ]]; then
    printf '%s' "${default_val}"
    return 0
  fi
  read -r -p "${label} [${default_val}]: " answer
  if [[ -z "${answer}" ]]; then
    printf '%s' "${default_val}"
  else
    printf '%s' "${answer}"
  fi
}

echo ""
echo "Configuration (press Enter to accept defaults)"
echo "----------------------------------------------"

OWNER_EMAIL="$(prompt_with_default "Tailscale owner login email (matches Tailscale-User-Login)" "${TS_LOGIN}")"
OWNER_EMAIL="$(printf '%s' "${OWNER_EMAIL}" | tr '[:upper:]' '[:lower:]' | xargs)"
if [[ -z "${OWNER_EMAIL}" ]]; then
  echo "Error: PATHFIT_OWNER_EMAIL is required." >&2
  exit 1
fi

TIMEZONE="$(prompt_with_default "IANA timezone for workout schedules" "${DEFAULT_TZ}")"
SERVE_PORT="$(prompt_with_default "Tailscale Serve HTTPS port for PathFit" "${SUGGESTED_PORT}")"
if ! [[ "${SERVE_PORT}" =~ ^[0-9]+$ ]] || [[ "${SERVE_PORT}" -lt 1 || "${SERVE_PORT}" -gt 65535 ]]; then
  echo "Error: Invalid port '${SERVE_PORT}'." >&2
  exit 1
fi

if [[ "${SERVE_PORT}" == "443" ]]; then
  APP_BASE_URL="https://${TS_DNS}"
else
  APP_BASE_URL="https://${TS_DNS}:${SERVE_PORT}"
fi

# 3. Detect Ollama + installed models (Reins-aware)
echo ""
echo "Checking local Ollama..."
OLLAMA_LOOPBACK_JSON="$(curl -fsS --max-time 3 "http://127.0.0.1:11434/api/tags" 2>/dev/null || true)"
OLLAMA_TS_JSON=""
OLLAMA_MODELS_RAW=""
OLLAMA_LOOPBACK_OK=0
OLLAMA_TS_ONLY=0

if [[ -n "${OLLAMA_LOOPBACK_JSON}" ]]; then
  OLLAMA_LOOPBACK_OK=1
  OLLAMA_MODELS_RAW="$(OLLAMA_JSON="${OLLAMA_LOOPBACK_JSON}" "${NODE_BIN}" -e '
    try {
      const d = JSON.parse(process.env.OLLAMA_JSON || "{}");
      const names = (d.models || []).map((m) => m.name || m.model || "").filter(Boolean);
      console.log(names.join("\n"));
    } catch {}
  ')"
elif [[ -n "${TS_IPV4}" ]]; then
  OLLAMA_TS_JSON="$(curl -fsS --max-time 3 "http://${TS_IPV4}:11434/api/tags" 2>/dev/null || true)"
  if [[ -n "${OLLAMA_TS_JSON}" ]]; then
    OLLAMA_TS_ONLY=1
    OLLAMA_MODELS_RAW="$(OLLAMA_JSON="${OLLAMA_TS_JSON}" "${NODE_BIN}" -e '
      try {
        const d = JSON.parse(process.env.OLLAMA_JSON || "{}");
        const names = (d.models || []).map((m) => m.name || m.model || "").filter(Boolean);
        console.log(names.join("\n"));
      } catch {}
    ')"
  fi
fi

DEFAULT_MODEL="qwen3.5:9b"
if [[ -n "${OLLAMA_MODELS_RAW}" ]]; then
  if printf '%s\n' "${OLLAMA_MODELS_RAW}" | grep -Fxq "qwen3.5:9b"; then
    DEFAULT_MODEL="qwen3.5:9b"
  else
    DEFAULT_MODEL="$(printf '%s\n' "${OLLAMA_MODELS_RAW}" | head -n 1)"
  fi
fi

if [[ "${OLLAMA_LOOPBACK_OK}" == "1" ]]; then
  echo "Ollama is reachable on 127.0.0.1:11434 (compatible with both PathFit and Reins)."
  if [[ -n "${OLLAMA_MODELS_RAW}" ]]; then
    echo "Installed Ollama models:"
    printf '%s\n' "${OLLAMA_MODELS_RAW}" | sed 's/^/  - /'
  else
    echo "No models are pulled in Ollama yet."
  fi
elif [[ "${OLLAMA_TS_ONLY}" == "1" ]]; then
  echo "Notice: Ollama responded on Tailscale IP ${TS_IPV4}:11434 (for Reins), but NOT on 127.0.0.1:11434."
  echo "PathFit requires loopback 127.0.0.1:11434 and will fall back cleanly to deterministic coaching until enabled."
  if [[ -n "${OLLAMA_MODELS_RAW}" ]]; then
    echo "Models found on ${TS_IPV4}:11434:"
    printf '%s\n' "${OLLAMA_MODELS_RAW}" | sed 's/^/  - /'
  fi
  echo ""
  echo "To let BOTH PathFit and Reins share Ollama without changing Reins on your phone:"
  echo "  Option A (strictest): bind Ollama to 127.0.0.1:11434 and run:"
  echo "    ${TAILSCALE_BIN} serve --bg --tcp 11434 tcp://127.0.0.1:11434"
  echo "  Option B (simplest): bind Ollama to 0.0.0.0:11434 (keep macOS Firewall enabled):"
  echo "    launchctl setenv OLLAMA_HOST \"0.0.0.0:11434\" && killall Ollama && open -a Ollama"
else
  echo "Ollama is not currently reachable on 127.0.0.1:11434."
  echo "PathFit will still work cleanly in deterministic Stoic fallback mode until Ollama is running."
fi

LLM_MODE="ollama"
CHOSEN_MODEL="$(prompt_with_default "Ollama model to use for PathFit coach (or type 'none' to disable LLM)" "${DEFAULT_MODEL}")"
if [[ "${CHOSEN_MODEL}" == "none" || "${CHOSEN_MODEL}" == "NONE" ]]; then
  LLM_MODE="none"
  CHOSEN_MODEL="qwen3.5:9b"
elif [[ "${OLLAMA_LOOPBACK_OK}" == "1" && -n "${CHOSEN_MODEL}" ]]; then
  if ! printf '%s\n' "${OLLAMA_MODELS_RAW}" | grep -Fxq "${CHOSEN_MODEL}"; then
    if command -v ollama >/dev/null 2>&1 && [[ "${NON_INTERACTIVE}" == "0" ]]; then
      read -r -p "Model '${CHOSEN_MODEL}' is not pulled yet. Run 'ollama pull ${CHOSEN_MODEL}' now? [y/N]: " PULL_ANS
      case "${PULL_ANS}" in
        y|Y|yes|YES)
          ollama pull "${CHOSEN_MODEL}"
          ;;
        *)
          echo "Skipping pull for now (you can run 'ollama pull ${CHOSEN_MODEL}' later)."
          ;;
      esac
    fi
  fi
fi

# Detect whether Web Push VAPID keys already exist in macOS Keychain
NOTIFIER_MODE="none"
if security find-generic-password -s "pathfit-vapid-public" -a "owner" >/dev/null 2>&1 && \
   security find-generic-password -s "pathfit-vapid-private" -a "owner" >/dev/null 2>&1; then
  NOTIFIER_MODE="webpush"
  echo "Detected existing Web Push VAPID keys in macOS Keychain (PATHFIT_NOTIFIER=webpush)."
else
  echo "Web Push VAPID keys not in Keychain yet (setting PATHFIT_NOTIFIER=none for now)."
fi

# 4. Create secure storage & log directories outside repo
DATA_DIR="${HOME}/Library/Application Support/PathFit"
BACKUP_DIR="${DATA_DIR}/backups"
LOG_DIR="${HOME}/Library/Logs/PathFit"
DB_PATH="${DATA_DIR}/pathfit.db"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"

mkdir -p "${DATA_DIR}" "${BACKUP_DIR}" "${LOG_DIR}" "${LAUNCH_AGENTS_DIR}"
chmod 700 "${DATA_DIR}" "${BACKUP_DIR}" "${LOG_DIR}"

# 5. Install dependencies, build production bundle, and seed SQLite
echo ""
echo "Installing npm dependencies..."
npm ci

echo ""
echo "Building PathFit production bundle (APP_BASE_URL=${APP_BASE_URL})..."
APP_BASE_URL="${APP_BASE_URL}" npm run build

echo ""
echo "Seeding SQLite database at ${DB_PATH}..."
PATHFIT_DB_PATH="${DB_PATH}" npm run seed
chmod 600 "${DB_PATH}"

# Preserve any existing GARMIN_KEY_EXPIRES_AT from a previous install
EXISTING_GARMIN_EXPIRES=""
if [[ -f "${LAUNCH_AGENTS_DIR}/com.pathfit.web.plist" ]]; then
  EXISTING_GARMIN_EXPIRES="$("${NODE_BIN}" -e '
    const fs = require("node:fs");
    const xml = fs.readFileSync(process.argv[1], "utf8");
    const m = /<key>GARMIN_KEY_EXPIRES_AT<\/key>\s*<string>([^<]*)<\/string>/.exec(xml);
    const val = m ? m[1].trim() : "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(val)) console.log(val);
  ' "${LAUNCH_AGENTS_DIR}/com.pathfit.web.plist" 2>/dev/null || true)"
fi

# 6. Render, lint, and load launchd agents (zero secrets inside plists)
echo ""
echo "Installing launchd services..."
"${NODE_BIN}" "${REPO_DIR}/node_modules/tsx/dist/cli.mjs" \
  "${REPO_DIR}/scripts/render-launchd-plists.ts" \
  --home-dir "${HOME}" \
  --repo-dir "${REPO_DIR}" \
  --node-bin "${NODE_BIN}" \
  --owner-email "${OWNER_EMAIL}" \
  --app-base-url "${APP_BASE_URL}" \
  --tz "${TIMEZONE}" \
  --db-path "${DB_PATH}" \
  --llm-mode "${LLM_MODE}" \
  --ollama-base-url "http://127.0.0.1:11434" \
  --ollama-model "${CHOSEN_MODEL}" \
  --notifier "${NOTIFIER_MODE}" \
  --garmin-key-expires-at "${EXISTING_GARMIN_EXPIRES}" \
  --out-dir "${LAUNCH_AGENTS_DIR}"

WEB_PLIST="${LAUNCH_AGENTS_DIR}/com.pathfit.web.plist"
TICK_PLIST="${LAUNCH_AGENTS_DIR}/com.pathfit.tick.plist"

plutil -lint "${WEB_PLIST}"
plutil -lint "${TICK_PLIST}"

USER_UID="$(id -u)"
launchctl bootout "gui/${USER_UID}/com.pathfit.web" >/dev/null 2>&1 || true
launchctl bootout "gui/${USER_UID}/com.pathfit.tick" >/dev/null 2>&1 || true

launchctl bootstrap "gui/${USER_UID}" "${WEB_PLIST}"
launchctl bootstrap "gui/${USER_UID}" "${TICK_PLIST}"

echo "Waiting for PathFit server on http://127.0.0.1:3000..."
SERVER_READY=0
for _ in $(seq 1 30); do
  if curl -sS -o /dev/null --max-time 1 "http://127.0.0.1:3000/" 2>/dev/null; then
    SERVER_READY=1
    break
  fi
  sleep 0.5
done

if [[ "${SERVER_READY}" != "1" ]]; then
  echo "Warning: PathFit did not respond on 127.0.0.1:3000 within 15s." >&2
  echo "Check logs: tail -n 50 \"${LOG_DIR}/web.err.log\"" >&2
fi

# 7. Configure private Tailscale Serve (tailnet-only, never Funnel, never touches port 11434)
echo ""
echo "Configuring Tailscale Serve (${APP_BASE_URL} -> http://127.0.0.1:3000)..."
SERVE_OK=1
if [[ "${SERVE_PORT}" == "443" ]]; then
  "${TAILSCALE_BIN}" serve --bg http://127.0.0.1:3000 || SERVE_OK=0
else
  "${TAILSCALE_BIN}" serve --bg --https="${SERVE_PORT}" http://127.0.0.1:3000 || SERVE_OK=0
fi

if [[ "${SERVE_OK}" != "1" ]]; then
  echo ""
  echo "Tailscale Serve could not be configured automatically."
  echo "Make sure HTTPS Certificates are enabled in Tailscale Admin Console -> DNS,"
  echo "then run:"
  if [[ "${SERVE_PORT}" == "443" ]]; then
    echo "  ${TAILSCALE_BIN} serve --bg http://127.0.0.1:3000"
  else
    echo "  ${TAILSCALE_BIN} serve --bg --https=${SERVE_PORT} http://127.0.0.1:3000"
  fi
fi

# 8. Run doctor to verify everything end-to-end
echo ""
npm run doctor || true

echo ""
echo "============================================="
echo "PathFit is ready!"
echo "Open on your iPhone (with Tailscale on):"
echo "  ${APP_BASE_URL}"
echo ""
echo "Tip: In iPhone Safari, tap Share -> Add to Home Screen for the standalone PWA."
echo "Reins on port 11434 was not modified."
echo ""
echo "Optional next steps (whenever you are ready):"
echo "  - Run live Ollama check: npm run doctor -- --test-llm"
echo "  - Add Garmin / Web Push keys: ./ops/keychain-setup.sh (then re-run ./ops/setup-mac.sh)"
echo "============================================="
