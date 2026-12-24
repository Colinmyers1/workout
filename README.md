# PathFit v1.0

PathFit is a single-owner, local-first Stoic fitness coach and training control room built for **Option A (All-in-One Apple Silicon Mac mini)** — private **Tailscale Serve** HTTPS, single **Next.js 16** server on loopback, local **SQLite**, optional loopback **Ollama (`qwen3.5:9b`)**, official **Garmin Connect Personal API**, plain-`fetch` **YouTube Data API v3**, and **zero-PHI Web Push PWA** alerts.

## Architecture

```mermaid
flowchart LR
  Owner["Owner Devices\n(iOS PWA / Browser)"] -->|"Private WireGuard HTTPS\nTailscale Serve (*.ts.net)"| Web["Next.js 16\n127.0.0.1:3000"]
  Launchd["macOS launchd\n(every 5 min)"] --> Tick["scripts/pathfit-tick.ts\nDST-aware ET scheduler"]

  Web --> SQLite[("Local SQLite (WAL)\nchmod 600 outside repo")]
  Tick --> SQLite

  Web -.->|"Optional loopback phrasing"| Ollama["Local Ollama\n127.0.0.1:11434 (qwen3.5:9b)"]
  Tick -.->|"Morning / rescue / Sunday only"| Ollama

  Web -->|"Keychain API key\nresidential IP fetch"| Garmin["Garmin Connect Personal API"]
  Tick --> Garmin
  Tick -.->|"Optional Sunday refresh"| YouTubeAPI["YouTube Data API v3\n(plain fetch)"]
  Tick -->|"RFC 8291 E2E\nzero-PHI copy only"| WebPush["Web Push PWA\n(push-only sw.js)"]
  Web -->|"Click-to-load facade\nyoutube-nocookie.com"| YouTubePlayer["YouTube Embed"]
```

### Key Design Choices

- **Zero public ports, zero cloud DB, zero third-party chat:** The web server binds strictly to `127.0.0.1:3000` and is reached only via Tailscale Serve (`Tailscale-User-Login` matched constant-time against `PATHFIT_OWNER_EMAIL`).
- **Deterministic rules first:** Coaching decisions live in pure TypeScript (`lib/coaching-rules.ts`, `lib/session-service.ts`). Local Ollama (`qwen3.5:9b`) handles optional calm Stoic phrasing with zero tool privileges and falls back cleanly when offline.
- **Explicit owner confirmation gate:** Chat proposals for athlete profile, baseline snapshots, 90-day OKRs, and strength benchmarks are quarantined as `pending` until explicitly confirmed via `POST /api/chat/confirm`.
- **Zero-PHI push alerts:** Web Push payloads contain strictly generic lock-screen-safe copy — never sleep, HRV, weight, injuries, lifts, or session details. `apps/web/public/sw.js` is strictly push-only (zero `fetch` interception and zero `CacheStorage` caching of HTML, API responses, or health data).
- **Click-to-load YouTube privacy facade:** `/s/[id]` never injects `https://www.youtube.com/iframe_api` or mounts a `youtube-nocookie.com` iframe until you explicitly click **Play Video**.
- **Secrets outside repo:** Store Garmin, YouTube, and VAPID keys in **macOS Keychain** via `ops/keychain-setup.sh` (env-var fallback exists strictly for Linux dev / automated tests).

## Quick Start (Local Development)

Requires **Node.js 22+**.

1. **Install dependencies**

   ```bash
   npm install
   ```

2. **Configure non-secret local defaults**

   Copy `.env.example` to `.env.local` (or export variables directly in your shell). For local UI development without Tailscale Serve, set `PATHFIT_DEV_BYPASS_AUTH=1` (ignored automatically in production or whenever `APP_BASE_URL` is non-loopback).

3. **Seed starter catalog (6 channels, 28 curated videos)**

   ```bash
   PATHFIT_DB_PATH="$HOME/.local/share/pathfit-dev/pathfit.db" npm run seed
   ```

4. **Start the loopback dev server**

   ```bash
   npm run dev
   ```

   Open `http://127.0.0.1:3000`.

5. **Run tests, typecheck, and production build**

   ```bash
   npm test
   npm run typecheck
   npm run build
   ```

   All Vitest suites run against isolated in-memory / scratch SQLite databases with zero external network calls required.

## Mac mini Production Deployment

Full step-by-step setup (Tailscale randomized naming before CT logs, `tailscale serve`, `lsof` loopback check, macOS Firewall, `pmset`, UPS, FileVault pre-boot safety, `age`-encrypted backups, quarterly restore drills, and 30-day rollback) lives in **[`ops/RUNBOOK.md`](ops/RUNBOOK.md)**.

### One-Command Setup (Mac mini + Tailscale + Ollama)

If Tailscale and Ollama are already set up on your Mac mini (including setups where an iPhone client such as **Reins** connects to Ollama over `Tailscale-IP:11434`):

```bash
./ops/setup-mac.sh
```

The installer auto-detects your Tailscale hostname/login, preserves any existing Tailscale Serve port 443 service (falling back to `:8443` if occupied) without touching port `11434`, detects installed Ollama models, builds and seeds SQLite outside the repo, installs and starts the `launchd` agents, configures tailnet-only `tailscale serve`, and runs `npm run doctor`.

To verify health or test live Ollama replies anytime:

```bash
npm run doctor
npm run doctor -- --test-llm
```

### Manual High-Level Steps

1. Set a neutral randomized Tailscale domain (`tailXXXX.ts.net`) and node name (`node-01`) **before** running `tailscale serve --bg http://127.0.0.1:3000`.
2. Build and seed the SQLite database under `~/Library/Application Support/PathFit/pathfit.db` (`chmod 600` in a `chmod 700` dir outside the repo and iCloud Drive).
3. Generate Web Push VAPID keys (`npx tsx scripts/generate-vapid.ts`) and store secrets in macOS Keychain (`./ops/keychain-setup.sh`).
4. Pull Ollama model locally: `OLLAMA_HOST=127.0.0.1:11434 ollama pull qwen3.5:9b`.
5. Install `ops/launchd/com.pathfit.web.plist` and `ops/launchd/com.pathfit.tick.plist` with placeholders filled (zero secrets inside plists).

## Secrets & Configuration

### macOS Keychain Secrets (Account: `owner`)

| Keychain Service | Linux/Test Env Fallback | Required | Purpose |
| --- | --- | --- | --- |
| `pathfit-garmin-key` | `GARMIN_PERSONAL_API_KEY` | Yes (for sync) | Garmin Connect Personal API key (residential IP → 24h in-memory JWT) |
| `pathfit-youtube-key` | `YOUTUBE_API_KEY` | Optional | YouTube Data API v3 key for Sunday catalog refresh (plain `fetch`) |
| `pathfit-vapid-public` | `VAPID_PUBLIC_KEY` | Optional | P-256 public key for RFC 8291 Web Push |
| `pathfit-vapid-private` | `VAPID_PRIVATE_KEY` | Optional | P-256 private key for RFC 8291 Web Push |

### Non-Secret Configuration (`.env.example` / `launchd` plists)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PATHFIT_OWNER_EMAIL` | — | Exact lowercase match against `Tailscale-User-Login` (fail-closed) |
| `APP_BASE_URL` | `http://127.0.0.1:3000` | Private `https://node-01.tailXXXX.ts.net` URL in production |
| `PATHFIT_TZ` | `America/New_York` | IANA timezone for DST-aware schedules and training weeks |
| `PATHFIT_DB_PATH` | `~/Library/Application Support/PathFit/pathfit.db` | Local SQLite DB file path |
| `GARMIN_KEY_EXPIRES_AT` | — | `YYYY-MM-DD` date driving 14-day pre-expiry key rotation reminders |
| `PATHFIT_LLM_MODE` | `ollama` (dev fallback: `none`) | `ollama` or `none` (deterministic Stoic copy only) |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Strictly loopback-only Ollama endpoint |
| `OLLAMA_MODEL` | `qwen3.5:9b` | Local Ollama model for zero-tool phrasing |
| `PATHFIT_NOTIFIER` | `none` | `none` or `webpush` |
| `VAPID_SUBJECT` | `mailto:owner@localhost` | Contact URI for Web Push VAPID claims |
| `PATHFIT_DEV_BYPASS_AUTH` | `0` | Must stay `0` in production (loopback + non-prod only) |

## DST-Aware `launchd` Schedule (`scripts/pathfit-tick.ts`)

`com.pathfit.tick` invokes `scripts/pathfit-tick.ts` every 5 minutes (`StartInterval = 300`). Each slot is claimed atomically in SQLite `schedule_runs` using composite primary key `(schedule_id, local_date)` so retries never duplicate workouts or notifications.

| Slot | Window (`America/New_York`) | LLM Call? | Behavior |
| --- | --- | --- | --- |
| `morning_dispatch` | `06:45–07:04` | Optional | Syncs Garmin if stale, creates morning `/s/[id]`, sends generic `morning_ready` push; skips rest days |
| `five_min_nudge` | `07:05–07:59` | Never | Conditional zero-PHI reminder only when today's scheduled session is still pending |
| `daytime_sweep` | `17:30–17:44` | Never | Silent Garmin sync; emits at most one `garmin_reauth` push per 24h on auth failure |
| `evening_retry` | `17:45–19:59` | Rescue only | Sends `evening_win` (0 LLM) if already active >= 15 min; skips rest days; otherwise creates evening + 10m streak-saver |
| `last_call` | `20:30–21:29` | Never | Conditional 10m streak-saver push if day is not won and not a rest day |
| `night_prep` | `21:30–22:59` | Never | Deterministic 1-line gear staging note + generic `night_prep` push |
| `sunday_review` | Sun `18:00–21:00` | Optional | Optional YouTube refresh + WHO grade, OKR pacing, and per-exercise progressive overload review |
| `garmin_key_expiry` | Daily `>= 06:45` | Never | Once-per-day zero-PHI alert when `GARMIN_KEY_EXPIRES_AT` is within 14 days |

Manual dry-run:

```bash
npm run tick -- --dry-run
npm run tick -- --slot morning_dispatch --now 2026-11-01T11:45:00Z --dry-run
```

## Security & Privacy Summary

- **Auth & CSRF:** Fail-closed `Tailscale-User-Login` + `Host` check, constant-time SHA-256 comparison, same-origin CSRF (`Sec-Fetch-Site` → `Origin` → `Referer`), `415` JSON check, streaming byte caps (`413`).
- **Headers & Boundaries:** Hardened CSP, `X-Robots-Tag: noindex, nofollow, noarchive`, `worker-src 'self'`, `Referrer-Policy: strict-origin-when-cross-origin` (prevents YouTube Error 153), `no-store` on `/`, `/s/*`, `/api/*`, and `/sw.js`, plus calm Stoic `error.tsx`, `global-error.tsx`, `not-found.tsx`, `unauthorized.tsx`, and `forbidden.tsx` pages that never leak stack traces, digests, or health data.
- **Garmin hygiene:** Weight converts grams ÷ `453.59237` → lbs; untrusted Garmin `activityName` is never copied into `activity_logs.trainer_note`; outbound fetches enforce `redirect: "error"`, byte caps, timeouts, and 5-minute sync cooldowns.
- **Backups:** Use `ops/backup.sh.template` (`sqlite3 .backup` + `PRAGMA integrity_check;` + client-side `age -r` encryption → optional Cloudflare R2 via `rclone`) alongside encrypted Time Machine.

## Scripts

- `npm run dev` — start Next.js 16 dev server (`apps/web`)
- `npm run build` — build production Next.js 16 bundle
- `npm run start` — start production server bound strictly to `127.0.0.1:3000`
- `npm run typecheck` — run root and `apps/web` TypeScript checks
- `npm test` — run Vitest unit and integration test suites
- `npm run seed` — idempotently seed starter YouTube catalog and `app_state`
- `npm run tick` — run `scripts/pathfit-tick.ts` once
- `npm run doctor` — inspect Node, SQLite, Ollama/Reins, Tailscale Serve, and loopback health (`--test-llm` for live inference)
- `npm run db:push` — push Drizzle SQLite schema
