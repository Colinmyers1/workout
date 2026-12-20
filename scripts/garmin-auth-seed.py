#!/usr/bin/env python3
"""Interactive MFA-aware CLI helper to seed Garmin Connect tokens into PathFit.

Uses `garminconnect>=0.3.0`'s native DI tokenstore (`client.dumps()`) instead of
deprecated `garth` OAuth1/OAuth2 files so seeded tokens hydrate directly inside
`services/garmin/garmin_adapter.py` without touching `~/.garth`.

Usage:
    export APP_BASE_URL="https://your-pathfit.vercel.app"
    export PATHFIT_INTERNAL_SECRET="..."
    python3 scripts/garmin-auth-seed.py --sync-now
"""

from __future__ import annotations

import argparse
import getpass
import json
import os
import sys
import urllib.error
import urllib.request
from typing import Any


def _strip_trailing_slash(url: str) -> str:
    return url.rstrip("/")


def _prompt_non_empty(label: str, *, secret: bool = False) -> str:
    while True:
        value = (getpass.getpass(label) if secret else input(label)).strip()
        if value:
            return value
        print("Value is required; please try again.", file=sys.stderr)


def _post_json(
    url: str,
    internal_secret: str,
    payload: dict[str, Any] | None = None,
    *,
    timeout: int = 45,
) -> tuple[int, str]:
    body = json.dumps(payload or {}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-PathFit-Internal-Secret": internal_secret,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", errors="replace")


def _authenticate_garmin(email: str, password: str) -> str:
    try:
        from garminconnect import Garmin
    except ImportError as exc:
        raise RuntimeError(
            "garminconnect>=0.3.0 is required. Install with: "
            "pip install -r services/garmin/requirements.txt"
        ) from exc

    def prompt_mfa() -> str:
        return _prompt_non_empty("Garmin MFA verification code: ")

    client = Garmin(email=email, password=password, prompt_mfa=prompt_mfa)
    status, mfa_state = client.login()
    if status == "needs_mfa":
        code = prompt_mfa()
        client.resume_login(mfa_state, code)

    raw_token_dump = client.client.dumps()
    if not raw_token_dump:
        raise RuntimeError("Garmin login succeeded but returned an empty token dump.")
    return raw_token_dump


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Authenticate with Garmin Connect (MFA-aware) and upload tokens to PathFit."
    )
    parser.add_argument(
        "--app-base-url",
        default=os.environ.get("APP_BASE_URL", "").strip(),
        help="PathFit web base URL (defaults to APP_BASE_URL env var).",
    )
    parser.add_argument(
        "--internal-secret",
        default=os.environ.get("PATHFIT_INTERNAL_SECRET", "").strip(),
        help="X-PathFit-Internal-Secret value (defaults to PATHFIT_INTERNAL_SECRET env var).",
    )
    parser.add_argument(
        "--email",
        default=os.environ.get("GARMIN_EMAIL", "").strip(),
        help="Garmin Connect email address (prompted if omitted).",
    )
    parser.add_argument(
        "--sync-now",
        action="store_true",
        help="After storing tokens, trigger POST <APP_BASE_URL>/api/garmin/sync.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)

    app_base_url = _strip_trailing_slash(args.app_base_url)
    if not app_base_url:
        app_base_url = _strip_trailing_slash(
            _prompt_non_empty("PathFit APP_BASE_URL (e.g. http://localhost:3000): ")
        )

    internal_secret = args.internal_secret
    if not internal_secret:
        internal_secret = _prompt_non_empty("PATHFIT_INTERNAL_SECRET: ", secret=True)

    email = args.email or _prompt_non_empty("Garmin Connect email: ")
    password = os.environ.get("GARMIN_PASSWORD") or _prompt_non_empty(
        "Garmin Connect password: ", secret=True
    )

    print("Authenticating with Garmin Connect (MFA prompt will appear if enabled)...")
    try:
        raw_token_dump = _authenticate_garmin(email, password)
    except Exception as exc:
        print(f"Garmin authentication failed: {exc}", file=sys.stderr)
        return 1

    tokens_url = f"{app_base_url}/api/garmin/tokens"
    print(f"Uploading Garmin token dump to {tokens_url} ...")
    status_code, resp_text = _post_json(
        tokens_url,
        internal_secret,
        {"rawTokenDump": raw_token_dump, "garminEmail": email},
    )
    if status_code >= 300:
        print(
            f"Token upload failed (HTTP {status_code}): {resp_text}",
            file=sys.stderr,
        )
        return 1
    print(f"Tokens stored successfully (HTTP {status_code}).")

    if args.sync_now:
        sync_url = f"{app_base_url}/api/garmin/sync"
        print(f"Triggering initial sync at {sync_url} ...")
        sync_status, sync_text = _post_json(sync_url, internal_secret, {})
        if sync_status >= 300:
            print(
                f"Sync failed (HTTP {sync_status}): {sync_text}",
                file=sys.stderr,
            )
            return 1
        print(f"Sync completed (HTTP {sync_status}): {sync_text}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
