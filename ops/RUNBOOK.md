# PathFit v1.0 — Mac mini Operations Runbook (Option A)

Single-owner, local-first setup on an Apple Silicon Mac mini running a single Next.js 16 server bound strictly to `127.0.0.1:3000`, exposed privately over **Tailscale Serve**, backed by local **SQLite**, local **Ollama (`qwen3.5:9b`)**, official **Garmin Connect Personal API**, and **zero-PHI Web Push PWA** alerts.

> Never store real secrets, personal emails, usernames, or tailnet hostnames inside this repository. Keep `.env*` files out of git and store API/VAPID keys in **macOS Keychain**.

---

## 1. Tailscale Setup (BEFORE First `tailscale serve`)

Enabling `tailscale serve` permanently publishes your `<node>.<tailnet>.ts.net` hostname in public Certificate Transparency (CT) logs.

1. In the Tailscale admin console, switch your tailnet name to a **randomized** tailnet domain (`tailXXXX.ts.net`).
2. Rename the Mac mini to a **neutral node name** such as `node-01` (never your name, `pathfit`, `workout`, or `health`).
3. Confirm the Mac mini runs Tailscale as a system daemon (`tailscale status`).
4. Configure **Tailscale Grants** so only your personal owner identity can reach port `443` on `node-01` (exclude tagged, guest, or shared devices).
5. On iOS, enable **Tailscale VPN On Demand** so tapping a Web Push alert over cellular connects cleanly to the private tailnet.

---

## 2. Loopback-Only Network Binding & Verification

Bind PathFit strictly to loopback (`127.0.0.1:3000`) and Ollama strictly to loopback (`127.0.0.1:11434`). Binding `0.0.0.0` allows LAN hosts to spoof `Tailscale-User-Login`.

1. Expose PathFit privately via **Tailscale Serve** (NEVER `tailscale funnel`):

   ```bash
   tailscale serve --bg http://127.0.0.1:3000
   tailscale serve status
   ```

   Confirm `tailscale serve status` shows `(tailnet only)` and **never** `Funnel on`.

2. Verify loopback-only listeners:

   ```bash
   lsof -nP -iTCP:3000 -sTCP:LISTEN
   lsof -nP -iTCP:11434 -sTCP:LISTEN
   ```

   Expected listen addresses: `127.0.0.1:3000` and `127.0.0.1:11434` (never `*:3000` or `0.0.0.0:3000`).

3. Confirm off-tailnet unreachability from a device **disconnected** from Tailscale (or cellular with Tailscale off):

   ```bash
   curl -I https://node-01.tailXXXX.ts.net/
   ```

   Expected: connection failure / unreachable (zero public ports exposed).

4. Enable the **macOS Application Firewall** (`System Settings -> Network -> Firewall`) and keep stealth mode enabled.

---

## 3. Power, UPS & FileVault Pre-Boot Safety

Apple Silicon Mac mini (M4/M6) idles at ~4 W (~$0.45–$1.10/mo), keeping always-on operation inexpensive.

1. Connect the Mac mini (and router/modem) to a **$50–$70 UPS**.
2. Prevent sleep and enable auto-restart after power loss:

   ```bash
   sudo pmset -a autorestart 1 sleep 0 disksleep 0 womp 1
   pmset -g custom
   ```

3. **FileVault pre-boot SSH unlock trap:** When FileVault is enabled, Homebrew/user `tailscaled` runs from the encrypted Data volume and is **not available** before the first pre-boot unlock.
   - Disable automatic macOS restart updates; apply updates manually when home using:

     ```bash
     sudo fdesetup authrestart
     ```

   - If you travel frequently and need remote recovery after a reboot, keep a **separate always-on LAN Tailscale subnet router** (for example, an Apple TV 4K or Raspberry Pi) or an IP-KVM on your local network.

---

## 4. Storage Permissions & Local Build

Keep the SQLite database outside both the git repository and iCloud Drive:

```bash
mkdir -p "$HOME/Library/Application Support/PathFit/backups"
mkdir -p "$HOME/Library/Logs/PathFit"
chmod 700 "$HOME/Library/Application Support/PathFit"
chmod 700 "$HOME/Library/Application Support/PathFit/backups"
chmod 700 "$HOME/Library/Logs/PathFit"
```

After `npm install` and building:

```bash
APP_BASE_URL="https://node-01.tailXXXX.ts.net" npm run build
PATHFIT_DB_PATH="$HOME/Library/Application Support/PathFit/pathfit.db" npm run seed
chmod 600 "$HOME/Library/Application Support/PathFit/pathfit.db"
```

Verify `pathfit.db` permissions remain `0600` (and exclude `~/Library/Application Support/PathFit` from iCloud Drive sync).

---

## 5. Secrets in macOS Keychain & Web Push VAPID

1. Generate a fresh P-256 VAPID keypair (prints interactive `-w` commands without writing files or exposing keys on argv):

   ```bash
   npx tsx scripts/generate-vapid.ts
   ```

2. Run the interactive Keychain helper (hidden input via `security add-generic-password ... -w`):

   ```bash
   ./ops/keychain-setup.sh
   ```

   Keychain service names (account `owner`):
   - `pathfit-garmin-key` (required for Garmin sync)
   - `pathfit-youtube-key` (optional for Sunday YouTube Data API v3 refresh)
   - `pathfit-vapid-public` (if `PATHFIT_NOTIFIER=webpush`)
   - `pathfit-vapid-private` (if `PATHFIT_NOTIFIER=webpush`)

3. **Rotating VAPID keys:** Store the new pair in Keychain, restart `com.pathfit.web`, open PathFit on each device, and click **Enable Alerts** again (`PushNotificationsControl` detects mismatched `applicationServerKey` bytes, removes the stale subscription, and re-subscribes).

---

## 6. Local Ollama (`qwen3.5:9b`) & Coexisting with Reins

1. Bind Ollama to loopback and pull the 9B model (fits comfortably inside 16 GB unified memory), or select any already-installed model via `OLLAMA_MODEL` (supported automatically by `./ops/setup-mac.sh`):

   ```bash
   OLLAMA_HOST=127.0.0.1:11434 ollama pull qwen3.5:9b
   ```

2. Confirm `lsof -nP -iTCP:11434 -sTCP:LISTEN` shows `127.0.0.1:11434` (or `*:11434` / `0.0.0.0:11434` if sharing Ollama with an iPhone client like **Reins** over Tailscale IP).
   - **If Reins connects over `Tailscale-IP:11434` and `127.0.0.1:11434` refuses connections:** keep Reins unchanged by either (a) binding Ollama to `127.0.0.1:11434` and forwarding port `11434` over Tailscale (`tailscale serve --bg --tcp 11434 tcp://127.0.0.1:11434`), or (b) binding `OLLAMA_HOST=0.0.0.0:11434` with macOS Firewall enabled. Run `npm run doctor` to verify both work together.
3. PathFit calls Ollama in **zero-tool phrasing mode** only. If Ollama is stopped or unreachable, both Coach Chat and `scripts/pathfit-tick.ts` fall back cleanly to deterministic Stoic coaching copy.
4. `scripts/pathfit-tick.ts` makes **zero LLM calls** on `five_min_nudge`, `daytime_sweep`, `last_call`, `night_prep`, rest days, and `wonDay` branches.

---

## 7. `launchd` Services

Copy the templates from `ops/launchd/` to `~/Library/LaunchAgents/`, replace placeholders (`__HOME__`, `__REPO_DIR__`, `__NODE_BIN__`, `__OWNER_EMAIL__`, `__NODE_NAME__`, `__TAILNET__`, `__GARMIN_KEY_EXPIRES_AT__`), validate, and load:

```bash
cp ops/launchd/com.pathfit.web.plist "$HOME/Library/LaunchAgents/"
cp ops/launchd/com.pathfit.tick.plist "$HOME/Library/LaunchAgents/"
# Optional (keep Disabled=true unless using Litestream alongside encrypted backups):
# cp ops/launchd/com.pathfit.litestream.plist "$HOME/Library/LaunchAgents/"

plutil -lint "$HOME/Library/LaunchAgents/com.pathfit.web.plist"
plutil -lint "$HOME/Library/LaunchAgents/com.pathfit.tick.plist"

launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.pathfit.web.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.pathfit.tick.plist"
```

Verify status and logs:

```bash
launchctl print "gui/$(id -u)/com.pathfit.web" | head -n 30
launchctl print "gui/$(id -u)/com.pathfit.tick" | head -n 30
tail -n 30 "$HOME/Library/Logs/PathFit/tick.log"
```

Dry-run a manual tick check without mutating SQLite:

```bash
PATHFIT_DB_PATH="$HOME/Library/Application Support/PathFit/pathfit.db" \
  npx tsx scripts/pathfit-tick.ts --dry-run
```

---

## 8. Garmin Connect Personal API Verification & Rotation

1. Create a **Garmin Connect Personal API** key (30/90/180/365-day expiry; max 1 active key) and store it via `./ops/keychain-setup.sh`.
2. Set the non-secret expiry date (`GARMIN_KEY_EXPIRES_AT=YYYY-MM-DD`) in both `com.pathfit.web.plist` and `com.pathfit.tick.plist`. Starting **14 days** before expiry, `garmin_key_expiry` emits at most one zero-PHI push reminder per day (when `PATHFIT_NOTIFIER=webpush` and VAPID keys are configured).
3. On first live sync from your Mac mini's residential IP, verify:
   - Daily summary (`intensity`, `activeMinutes`), overnight `sleep`, and `hrv` populate in the Control Room.
   - `weight` conversion matches **grams ÷ `453.59237`** (lbs).
   - Check whether the optional `maxmet` VO2 max endpoint responds `200` or `404` on your account (PathFit parses gracefully either way and never displays `vo2Max`/`restingHr`/`weightLbs` in `/s/[id]` or push alerts).
   - Confirm Garmin activity names are **never** copied into `activity_logs.trainer_note`.
4. To rotate an expiring key: generate a new key in Garmin Developer Portal, save it via `./ops/keychain-setup.sh`, update `GARMIN_KEY_EXPIRES_AT` in both plists, reload both agents, and click **Sync Garmin**.

---

## 9. Hardened Client & Notification Hygiene

- **Browser:** Use a dedicated, **extension-free** browser profile or the standalone iOS/macOS **PWA** (`Add to Home Screen`) so extensions with `<all_urls>` access cannot read the Control Room DOM.
- **iOS Lock Screen:** Set notification previews to **When Unlocked** (`Settings -> Notifications -> Show Previews -> When Unlocked`). Even though Web Push payloads carry generic zero-PHI text only, keeping previews gated adds defense-in-depth.
- **YouTube player:** `/s/[id]` uses a click-to-load facade and never loads `iframe_api` or `youtube-nocookie.com` until you click **Play Video**. Keep `Referrer-Policy: strict-origin-when-cross-origin` (removing referrer causes YouTube Error 153).

---

## 10. Encrypted Backups & Quarterly Restore Drill

Cloud object storage (e.g., Cloudflare R2) encrypts with provider-managed keys by default — always encrypt **client-side with `age`** before uploading.

1. Generate an `age` keypair (keep the private identity key offline in a password manager / encrypted recovery drive; put only the `age1...` public recipient key in automation).
2. Enable **encrypted Time Machine** for local disk backups.
3. Schedule `./ops/backup.sh.template` (copied to `~/Library/Application Support/PathFit/backup.sh`, `chmod 700`) via `launchd` or run daily with `AGE_RECIPIENT` (and optional `R2_REMOTE` via `rclone`).
   - Note on `com.pathfit.litestream.plist`: keep `Disabled=true` unless you add client-side encryption or accept provider-managed R2 encryption.
4. **Quarterly restore drill** (never skip):

   ```bash
   age -d -i /path/to/offline-age-key.txt \
     -o /tmp/pathfit-restore-check.db \
     "$HOME/Library/Application Support/PathFit/backups/<latest>.db.age"
   sqlite3 /tmp/pathfit-restore-check.db "PRAGMA integrity_check;"
   sqlite3 /tmp/pathfit-restore-check.db "SELECT count(*) FROM workout_sessions;"
   rm -f /tmp/pathfit-restore-check.db
   ```

   Expected integrity output: `ok`.

---

## 11. Quarterly & Annual Hygiene Checklist

- Run `npm audit --omit=dev` (do **not** run `npm audit fix --force`).
- Verify `tailscale serve status` (no Funnel!) and `lsof` loopback bindings.
- Test UPS battery transfer briefly and confirm `pmset -g custom`.
- Confirm `garmin_key_expiry` countdown and rotate Garmin Personal API key before expiry.
- Complete the quarterly `age -d` SQLite restore drill.
- Apply macOS updates manually via `sudo fdesetup authrestart` (when home or behind a verified LAN subnet router).

---

## 12. 30-Day Rollback Plan

If migrating from an earlier cloud deployment:

1. **Pause / leave prior cloud infrastructure read-only for 30 days** — do **not** delete databases or projects on day 1.
2. Confirm **7 consecutive mornings** of:
   - Automated Garmin sync and `morning_dispatch` execution in `tick.log`
   - Zero-PHI Web Push delivery arriving on your phone
   - Cellular `/s/[id]` workout player playback via Tailscale VPN On Demand
3. Confirm one complete `age -d` restore drill (`PRAGMA integrity_check;` → `ok`), `lsof` loopback check, and off-tailnet unreachable check.
4. Only after day 30 with clean checks, decommission prior cloud resources, revoke old OAuth credentials, and archive any exported snapshots encrypted offline.
