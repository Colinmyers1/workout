#!/usr/bin/env bash
set -euo pipefail

# Interactive macOS Keychain setup for PathFit v1.0 (Option A).
# Uses `security add-generic-password ... -w` so secret values are prompted
# interactively without echoing and never appear in shell history or process argv.

ACCOUNT="owner"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This helper requires macOS (security CLI for Keychain)." >&2
  exit 1
fi

if ! command -v security >/dev/null 2>&1; then
  echo "macOS 'security' command not found on PATH." >&2
  exit 1
fi

store_secret() {
  local service="$1"
  local label="$2"
  echo ""
  echo "Storing ${label} in macOS Keychain (service: ${service}, account: ${ACCOUNT})"
  echo "Paste the value when prompted (input will be hidden):"
  security add-generic-password -s "${service}" -a "${ACCOUNT}" -U -w
  echo "Saved ${service}."
}

prompt_optional_secret() {
  local service="$1"
  local label="$2"
  local answer=""
  echo ""
  read -r -p "Configure optional ${label} (${service}) now? [y/N]: " answer
  case "${answer}" in
    y|Y|yes|YES)
      store_secret "${service}" "${label}"
      ;;
    *)
      echo "Skipped ${service}."
      ;;
  esac
}

echo "PathFit macOS Keychain Setup"
echo "----------------------------"
echo "Required: Garmin Connect Personal API key"
echo "Optional: YouTube Data API v3 key, Web Push VAPID public/private keys"

store_secret "pathfit-garmin-key" "Garmin Connect Personal API key"
prompt_optional_secret "pathfit-youtube-key" "YouTube Data API v3 key"
prompt_optional_secret "pathfit-vapid-public" "Web Push VAPID public key"
prompt_optional_secret "pathfit-vapid-private" "Web Push VAPID private key"

echo ""
echo "Keychain setup finished."
echo "Remember to record your non-secret GARMIN_KEY_EXPIRES_AT (YYYY-MM-DD) in your launchd plists."
