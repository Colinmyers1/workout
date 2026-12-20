# PathFit v1.0

PathFit is a single-owner, Stoic AI fitness coach and workout control room hosted on **Vercel** using **Vercel Services** (`vercel.ts` via `withEve`). It combines a Next.js 16 web dashboard and distraction-free YouTube workout player, an `eve` coaching agent with Telegram webhooks and scheduled check-ins, a private Python FastAPI Garmin sidecar, and Neon Postgres.

## Architecture

```mermaid
flowchart LR
  User["Owner (Browser / Mobile)"] -->|HTTPS + Better Auth| Web["web (Next.js 16)\napps/web"]
  Telegram["Telegram Bot API"] -->|Webhook /eve/v1/telegram| Eve["eve Agent Service\nagent/"]
  Schedules["Vercel Schedules\n(7 ET cron jobs)"] --> Eve
  Web -->|"/eve/v1/* (useEveAgent)"| Eve

  Eve --> Gateway["Vercel AI Gateway\n(OIDC or API Key)"]
  Eve -->|"GARMIN_INTERNAL_URL\n+ X-PathFit-Internal-Secret"| Garmin["garmin (Private FastAPI)\nservices/garmin"]
  Web -->|"GARMIN_INTERNAL_URL\n+ X-PathFit-Internal-Secret"| Garmin

  Web --> Neon["Neon Postgres\n(Drizzle ORM)"]
  Eve --> Neon
  Garmin -->|"POST /garmin/tokens\n(encrypted garth dump)"| Neon

  Garmin -->|garth OAuth tokens| GarminCloud["Garmin Connect"]
  Eve -.->|"Optional YOUTUBE_API_KEY"| YouTubeAPI["YouTube Data API v3"]
  Web -->|"YouTube IFrame API"| YouTubePlayer["YouTube Embed Player"]
```

### Services in `vercel.ts`

- **`web`** (`framework: "nextjs"`, `root: "apps/web"`): Control Room (`/`), Sign-In (`/sign-in`), 3-stage distraction-free workout player (`/s/[id]`), Better Auth routes (`/api/auth/*`), and internal/owner API routes (`/api/dashboard`, `/api/sessions/*`, `/api/state`, `/api/garmin/*`).
- **`eve`** (`agent/`, mounted automatically at `/eve/v1/*`): Stoic coaching agent using Vercel AI Gateway (`anthropic/claude-sonnet-4.6` by default), 6 on-demand coaching skills, 5 tools (`garmin_sync`, `benchmarks_db`, `create_session`, `youtube_discover`, `no_reply`), Telegram channel adapter, and 7 `America/New_York` schedules.
- **`garmin`** (`root: "services/garmin"`, `entrypoint: "main:app"`): **Private** Python FastAPI service with no public top-level route. Reachable only from `web` and `eve` via the `GARMIN_INTERNAL_URL` service binding and protected by `X-PathFit-Internal-Secret`.

## Local Development

Requires **Node.js 24+** (required by `eve@1.21.0` CLI and recommended for the Vercel runtime) and **Python 3.11+**.

1. **Install dependencies**

   ```bash
   npm install
   ```

2. **Configure environment variables**

   ```bash
   cp .env.example .env.local
   ```

   Fill in `DATABASE_URL` (Neon Postgres URL), `BETTER_AUTH_SECRET`, `GARMIN_TOKEN_ENCRYPTION_KEY` (`openssl rand -base64 32`), `PATHFIT_INTERNAL_SECRET`, and any optional keys. For local UI previews without Vercel OAuth, you may set `PATHFIT_DEV_BYPASS_AUTH=1` or enable `PATHFIT_ENABLE_DEV_EMAIL_AUTH=1` / `NEXT_PUBLIC_ENABLE_DEV_EMAIL_AUTH=1` (**must stay `0` in production**).

3. **Push schema and seed starter catalog**

   ```bash
   npm run db:push
   npm run seed
   ```

   `npm run seed` runs `npx dotenv -e .env.local -- tsx scripts/seed.ts`, which ensures `app_state` row `id = 1` and idempotently seeds 6 whitelisted YouTube channels and 28 curated videos across all 7 buckets (`warmup`, `cooldown`, `strength`, `cardio`, `mobility`, `core`, `streak_saver`).

4. **Start local dev servers**

   In separate terminals:

   ```bash
   # eve agent service (/eve/v1/*)
   npm run dev

   # Next.js 16 web app (http://localhost:3000)
   npm run dev --workspace=apps/web
   ```

   To run the Python Garmin service locally, install `services/garmin/requirements.txt` in a virtualenv, start `uvicorn main:app --app-dir services/garmin --port 8000`, and set `GARMIN_SERVICE_URL=http://localhost:8000` in `.env.local`.

5. **Run checks & tests**

   ```bash
   npm test
   npm run typecheck
   pytest services/garmin/tests
   ```

   `tests/garmin-dedup.test.ts` runs real Postgres SQL against an in-memory `@electric-sql/pglite` instance, so `npm test` needs no external database.

## Vercel Deployment

1. **Link project and provision Neon Postgres**

   ```bash
   vercel link
   vercel install neon
   ```

   This provisions a Neon database and adds `DATABASE_URL` to your Vercel environment.

2. **Create a Sign in with Vercel OAuth App**

   In your Vercel team/account settings, create an OAuth application with:
   - **Callback URL**: `https://<domain>/api/auth/callback/vercel` (add `http://localhost:3000/api/auth/callback/vercel` for local OAuth testing)
   - Copy the generated client ID and secret into `VERCEL_CLIENT_ID` and `VERCEL_CLIENT_SECRET`.

3. **Configure Environment Variables**

   Set the following variables in Vercel (Production & Preview as appropriate):

   | Variable | Required | Default / Example | Description |
   | --- | --- | --- | --- |
   | `DATABASE_URL` | Yes | *(from `vercel install neon`)* | Neon Postgres connection string |
   | `AI_GATEWAY_MODEL` | No | `anthropic/claude-sonnet-4.6` | Vercel AI Gateway model identifier |
   | `AI_GATEWAY_API_KEY` | Local only | *(empty on Vercel)* | Optional locally; Vercel uses OIDC automatically in production |
   | `BETTER_AUTH_SECRET` | Yes | `openssl rand -base64 32` | Session signing secret for Better Auth |
   | `BETTER_AUTH_URL` | Yes | `https://<domain>` | Public base URL for Better Auth callbacks |
   | `VERCEL_CLIENT_ID` | Yes | — | Sign in with Vercel OAuth client ID |
   | `VERCEL_CLIENT_SECRET` | Yes | — | Sign in with Vercel OAuth client secret |
   | `ALLOWED_OWNER_EMAIL` | Yes | `you@example.com` | Single owner email allowed to sign up and create sessions (case-insensitive exact match) |
   | `TELEGRAM_BOT_TOKEN` | Yes | — | Bot token from `@BotFather` |
   | `TELEGRAM_BOT_USERNAME` | Yes | `pathfit_coach_bot` | Bot handle without leading `@` |
   | `TELEGRAM_WEBHOOK_SECRET_TOKEN` | Yes | `openssl rand -hex 32` | Shared secret verified on `/eve/v1/telegram` |
   | `TELEGRAM_ALLOWED_USER_ID` | Yes | Numeric Telegram user ID | Only private messages from this user ID are processed |
   | `TELEGRAM_CHAT_ID` | Yes | Numeric Telegram chat ID | Destination chat for scheduled dispatches and alerts |
   | `GARMIN_TOKEN_ENCRYPTION_KEY` | Yes | `openssl rand -base64 32` | 32-byte AES-256-GCM key (44-char base64 or 64-char hex), shared between TS and Python |
   | `PATHFIT_INTERNAL_SECRET` | Yes | `openssl rand -hex 32` | Shared secret sent as `X-PathFit-Internal-Secret` to the private Garmin service & token endpoints |
   | `GARMIN_SERVICE_URL` | Local only | `http://localhost:8000` | Optional local override when not running under Vercel Services |
   | `GARMIN_INTERNAL_URL` | Auto-injected | *(Vercel binding)* | Automatically injected by `vercel.ts` on both `web` and `eve` pointing at private `garmin` |
   | `YOUTUBE_API_KEY` | Optional | — | YouTube Data API v3 key for weekly catalog refreshes |
   | `APP_BASE_URL` | Yes | `https://<domain>` | Used in workout session links (`/s/[id]`) sent via Telegram |
   | `PATHFIT_TZ` | No | `America/New_York` | IANA timezone for dates, weeks, and schedule checks |
   | `PATHFIT_ENABLE_DEV_EMAIL_AUTH` | No | `0` | Keep `0` in production (enables email/password auth only for local dev) |
   | `NEXT_PUBLIC_ENABLE_DEV_EMAIL_AUTH` | No | `0` | Keep `0` in production (shows local dev email form on `/sign-in`) |
   | `PATHFIT_DEV_BYPASS_AUTH` | No | `0` | Keep `0` in production (ignored when `NODE_ENV=production`) |

4. **Push schema, seed database, and deploy**

   ```bash
   # Pull prod env vars or export DATABASE_URL, then push schema & seed
   vercel env pull .env.local
   npm run db:push
   npm run seed

   # Deploy all 3 Vercel Services
   vercel deploy --prod
   ```

## Telegram Bot Setup

1. Message `@BotFather` on Telegram and run `/newbot` to obtain `TELEGRAM_BOT_TOKEN` and `TELEGRAM_BOT_USERNAME`.
2. Send any message to your new bot, then fetch your numeric `from.id` / `chat.id` via `getUpdates` (e.g. `curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates"`) and save them to `TELEGRAM_ALLOWED_USER_ID` and `TELEGRAM_CHAT_ID`.
3. Register the webhook pointing to the `eve` adapter at `/eve/v1/telegram` with your secret token:

   ```bash
   curl -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
     -H "Content-Type: application/json" \
     -d '{
       "url": "https://<domain>/eve/v1/telegram",
       "secret_token": "'"${TELEGRAM_WEBHOOK_SECRET_TOKEN}"'",
       "allowed_updates": ["message"]
     }'
   ```

   Verify the webhook status with:

   ```bash
   curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo"
   ```

## Garmin Connect Token Seed & Re-Auth

Garmin sessions are seeded once locally (so MFA is handled interactively on your machine) and encrypted in Postgres with AES-256-GCM using `GARMIN_TOKEN_ENCRYPTION_KEY`. The Python Garmin service never relies on `~/.garth` disk state on Vercel — it decrypts tokens in memory per request and returns `rotatedEncryptedTokens` whenever `garth` rotates credentials.

1. **One-time seed (requires `PATHFIT_INTERNAL_SECRET` in env or prompt)**

   ```bash
   python3 scripts/garmin-auth-seed.py --url https://<domain> --sync-now
   ```

   The script prompts for your Garmin email, password, and MFA code (if challenged), dumps the `garth` session tokens, posts them to `POST https://<domain>/api/garmin/tokens` with `X-PathFit-Internal-Secret`, and immediately triggers `POST https://<domain>/api/garmin/sync` when `--sync-now` is passed.

2. **Re-auth workflow on `needs_reauth` alerts**

   If Garmin returns HTTP `401` or `403`, PathFit sets `app_state.garmin_status = 'needs_reauth'` and sends **at most one Telegram alert per 24 hours** (cooldown tracked via `garmin_needs_reauth_alerted_at`). When alerted, re-run:

   ```bash
   python3 scripts/garmin-auth-seed.py --url https://<domain> --sync-now
   ```

   Uploading fresh tokens or completing a successful sync automatically restores `garmin_status = 'connected'` and clears the alert cooldown timestamp.

## Optional YouTube Data API v3 Refresh

PathFit ships with 6 whitelisted channels (Caroline Girvan, Juice & Toya, Heather Robertson, Tom Merrick, FitnessBlender, DanielPT) and 28 curated starter videos across all 7 buckets — no API key is required to run out of the box.

To keep the catalog automatically topped up with recent uploads:

1. Enable **YouTube Data API v3** in Google Cloud Console and create an API key.
2. Set `YOUTUBE_API_KEY` in Vercel (and `.env.local` for local runs).
3. The Sunday 6:00 PM ET schedule calls `refreshYouTubeCatalog` automatically, scanning enabled channels in `youtube_channels`, skipping videos under 4 minutes or over 65 minutes, and classifying bucket and difficulty tier (1–3). When `YOUTUBE_API_KEY` is unset, the refresh returns `{ status: "skipped" }` cleanly without failing the Sunday review.

## Schedules & Vercel Hobby Jitter Resilience

All 7 schedules run in `America/New_York`:

| Schedule | Cron (ET) | Purpose |
| --- | --- | --- |
| `night-prep` | `30 21 * * *` (9:30 PM) | 1-line next-morning gear prep |
| `morning-dispatch` | `45 6 * * *` (6:45 AM) | Pulls Garmin sleep/HRV, checks ramp & downgrade rules, creates `/s/[id]`, sends <50-word Stoic dispatch |
| `five-min-nudge` | `5 7 * * *` (7:05 AM) | Conditional — skipped on rest days, evening deferrals, or completed sessions |
| `daytime-garmin-sweep` | `30 17 * * *` (5:30 PM) | Silent Garmin sync; alerts on Telegram only when freshly entering `needs_reauth` |
| `evening-retry` | `45 17 * * *` (5:45 PM) | Staleness-checked Garmin retry + evening win celebration or workout/streak-saver link |
| `last-call` | `30 20 * * *` (8:30 PM) | Conditional — skipped if already active >=15 min, completed, or rest day |
| `sunday-review` | `0 18 * * 0` (Sun 6:00 PM) | Optional YouTube catalog refresh + weekly WHO grade, OKR pacing, and plateau review |

### Handling Vercel Hobby 15-Minute Schedule Jitter

On the Vercel Hobby plan, cron executions can jitter by up to ±15 minutes. To prevent the evening check-in from acting on stale Garmin telemetry if the 5:30 PM sweep fires late or overlaps:

1. **`daytime-garmin-sweep` (5:30 PM ET)** runs `syncGarminDaily` silently in the background and stamps `app_state.last_garmin_sync_at`.
2. **`evening-retry` (5:45 PM ET)** checks `isGarminSyncStale(appState.lastGarminSyncAt, now, 30)` before messaging. If the last successful sync is missing or older than 30 minutes, it executes `syncGarminDaily` inline first so evening workout vs. daytime-win logic always sees fresh Garmin data.
3. Because Garmin ingestion is idempotent on `garmin_activity_id` and deduplicates against completed YouTube logs within ±45 minutes, overlapping or retried syncs never create duplicate rows or double-count weekly strength sessions.
