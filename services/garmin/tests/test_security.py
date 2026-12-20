"""Security regression tests (TDD RED phase) for the Garmin sidecar and seed CLI."""

from __future__ import annotations

import base64
import importlib.util
import json
import sys
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

SERVICE_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = SERVICE_DIR.parents[1]
SEED_SCRIPT_PATH = REPO_ROOT / "scripts" / "garmin-auth-seed.py"

if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

import crypto  # noqa: E402
from garmin_adapter import AdapterSyncResult, GarminReauthRequiredError  # noqa: E402
from main import create_app  # noqa: E402

TEST_KEY_B64 = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="
OTHER_KEY_B64 = "ZmVkY2JhOTg3NjU0MzIxMGZlZGNiYTk4NzY1NDMyMTA="
TEST_IV_B64 = "AAECAwQFBgcICQoL"
TEST_SECRET = "test-pathfit-internal-secret-2026"
SHORT_SECRET = "shortsecret"  # 11 chars (< 16)


class StubAdapter:
    def __init__(self, *, error: Exception | None = None) -> None:
        self.error = error
        self.calls = 0

    def fetch_daily(
        self,
        token_dump: Any,
        *,
        local_date: str | None = None,
        garmin_email: str | None = None,
    ) -> AdapterSyncResult:
        self.calls += 1
        if self.error is not None:
            raise self.error
        return AdapterSyncResult(
            data={
                "localDate": local_date or "2026-12-20",
                "sleepHours": 7.2,
                "hrv": 60.0,
                "baselineHrv": 58.0,
                "restingHr": 54,
                "weeklyIntensityMins": 150,
                "weightLbs": 180.0,
                "vo2Max": 48.5,
                "activities": [],
            }
        )

    def fetch_baseline(
        self,
        token_dump: Any,
        *,
        local_date: str | None = None,
        garmin_email: str | None = None,
    ) -> AdapterSyncResult:
        self.calls += 1
        if self.error is not None:
            raise self.error
        return AdapterSyncResult(
            data={
                "capturedAt": local_date or "2026-12-20",
                "weightLbs": 180.0,
                "vo2Max": 48.5,
                "restingHr": 54,
                "avgWeeklyIntensityMins": 150,
                "baselineHrv": 58.0,
                "benchmarksJson": {"windowDays": 30},
            }
        )


class SpyCredentialStore:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def upsert_garmin_credentials(
        self,
        *,
        encrypted_tokens: str,
        iv: str,
        auth_tag: str,
        garmin_email: str | None = None,
    ) -> str:
        self.calls.append(
            {
                "encrypted_tokens": encrypted_tokens,
                "iv": iv,
                "auth_tag": auth_tag,
                "garmin_email": garmin_email,
            }
        )
        return "2026-12-20T19:00:00Z"


def _load_seed_module() -> Any:
    spec = importlib.util.spec_from_file_location("garmin_auth_seed", SEED_SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(autouse=True)
def security_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GARMIN_TOKEN_ENCRYPTION_KEY", TEST_KEY_B64)
    monkeypatch.setenv("PATHFIT_INTERNAL_SECRET", TEST_SECRET)
    monkeypatch.setenv("PATHFIT_TZ", "America/New_York")


@pytest.mark.parametrize("path", ["/openapi.json", "/docs", "/redoc"])
def test_openapi_and_docs_disabled(path: str) -> None:
    app = create_app(garmin_adapter=StubAdapter(), credential_store=SpyCredentialStore())
    client = TestClient(app)
    res = client.get(path)
    assert res.status_code == 404, f"Expected 404 for {path}, got {res.status_code}"


@pytest.mark.parametrize(
    "path",
    ["/garmin/sync/daily", "/garmin/sync/baseline", "/garmin/tokens"],
)
def test_short_internal_secret_rejected(
    path: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PATHFIT_INTERNAL_SECRET", SHORT_SECRET)
    app = create_app(garmin_adapter=StubAdapter(), credential_store=SpyCredentialStore())
    client = TestClient(app)
    payload: dict[str, Any]
    if path == "/garmin/tokens":
        payload = {"rawTokenDump": {"di_token": "tok"}}
    else:
        payload = crypto.encrypt_json({"di_token": "tok"})

    res = client.post(
        path,
        json=payload,
        headers={"X-PathFit-Internal-Secret": SHORT_SECRET},
    )
    assert res.status_code == 401


def test_tokens_rejects_tampered_or_wrong_key_pre_encrypted_fields() -> None:
    store = SpyCredentialStore()
    app = create_app(garmin_adapter=StubAdapter(), credential_store=store)
    client = TestClient(app)

    # 1. Tampered auth tag
    tampered = crypto.encrypt_json({"di_token": "tok"})
    tag = bytearray(base64.b64decode(tampered["authTag"]))
    tag[0] ^= 0xAA
    tampered["authTag"] = base64.b64encode(bytes(tag)).decode("ascii")

    res_tampered = client.post(
        "/garmin/tokens",
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json={**tampered, "garminEmail": "owner@example.com"},
    )
    assert res_tampered.status_code == 400
    assert store.calls == []

    # 2. Encrypted with a different key
    wrong_key = crypto.encrypt_json({"di_token": "tok"}, key_override=OTHER_KEY_B64)
    res_wrong_key = client.post(
        "/garmin/tokens",
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json={**wrong_key, "garminEmail": "owner@example.com"},
    )
    assert res_wrong_key.status_code == 400
    assert store.calls == []


@pytest.mark.parametrize("path", ["/garmin/sync/daily", "/garmin/sync/baseline"])
def test_sync_responses_include_security_headers_on_success_and_error(path: str) -> None:
    valid_payload = crypto.encrypt_json({"di_token": "tok"})

    # Success response
    ok_app = create_app(garmin_adapter=StubAdapter(), credential_store=SpyCredentialStore())
    ok_client = TestClient(ok_app)
    ok_res = ok_client.post(
        path,
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json=valid_payload,
    )
    assert ok_res.status_code == 200
    assert "no-store" in ok_res.headers.get("cache-control", "").lower()
    assert ok_res.headers.get("x-content-type-options", "").lower() == "nosniff"

    # 401 unauthorized response (wrong secret)
    unauth_res = ok_client.post(
        path,
        headers={"X-PathFit-Internal-Secret": "wrong-secret-value-long"},
        json=valid_payload,
    )
    assert unauth_res.status_code == 401
    assert "no-store" in unauth_res.headers.get("cache-control", "").lower()
    assert unauth_res.headers.get("x-content-type-options", "").lower() == "nosniff"

    # 400 decryption failure response
    bad_res = ok_client.post(
        path,
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json={
            "encryptedTokens": "VsfTGbV0vY6S/gHfBae3bZIqL6VSnk66XQ==",
            "iv": TEST_IV_B64,
            "authTag": "AAAAAAAAAAAAAAAAAAAAAA==",
        },
    )
    assert bad_res.status_code == 400
    assert "no-store" in bad_res.headers.get("cache-control", "").lower()
    assert bad_res.headers.get("x-content-type-options", "").lower() == "nosniff"

    # 401 Garmin reauth error response
    reauth_app = create_app(
        garmin_adapter=StubAdapter(error=GarminReauthRequiredError("Expired")),
        credential_store=SpyCredentialStore(),
    )
    reauth_client = TestClient(reauth_app)
    reauth_res = reauth_client.post(
        path,
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json=valid_payload,
    )
    assert reauth_res.status_code == 401
    assert "no-store" in reauth_res.headers.get("cache-control", "").lower()
    assert reauth_res.headers.get("x-content-type-options", "").lower() == "nosniff"


@pytest.mark.parametrize("path", ["/garmin/sync/daily", "/garmin/sync/baseline"])
@pytest.mark.parametrize(
    "bad_date",
    ["2026-12-20; DROP TABLE app_state", "not-a-date", "2026-13-45"],
)
def test_invalid_local_date_returns_422(path: str, bad_date: str) -> None:
    adapter = StubAdapter()
    app = create_app(garmin_adapter=adapter, credential_store=SpyCredentialStore())
    client = TestClient(app)
    payload = {**crypto.encrypt_json({"di_token": "tok"}), "localDate": bad_date}

    res = client.post(
        path,
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json=payload,
    )
    assert res.status_code == 422
    assert adapter.calls == 0


def test_error_responses_do_not_leak_raw_token_or_upstream_secret() -> None:
    leaked_marker = "di_refresh_token=SUPERSECRET123"

    # 401 auth expiry response must sanitize upstream exception message
    reauth_app = create_app(
        garmin_adapter=StubAdapter(
            error=GarminReauthRequiredError(f"Upstream rejected {leaked_marker}")
        ),
        credential_store=SpyCredentialStore(),
    )
    reauth_client = TestClient(reauth_app)
    reauth_res = reauth_client.post(
        "/garmin/sync/daily",
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json=crypto.encrypt_json({"di_token": "tok"}),
    )
    assert reauth_res.status_code == 401
    assert "SUPERSECRET123" not in reauth_res.text
    assert "di_refresh_token" not in reauth_res.text

    # 400 decryption failure response must not echo raw exception details or inputs
    ok_app = create_app(garmin_adapter=StubAdapter(), credential_store=SpyCredentialStore())
    ok_client = TestClient(ok_app)
    bad_res = ok_client.post(
        "/garmin/sync/daily",
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json={
            "encryptedTokens": leaked_marker,
            "iv": TEST_IV_B64,
            "authTag": "AAAAAAAAAAAAAAAAAAAAAA==",
        },
    )
    assert bad_res.status_code == 400
    assert "SUPERSECRET123" not in bad_res.text
    assert "di_refresh_token" not in bad_res.text


def test_crypto_rejects_all_zero_key_and_oversized_ciphertext() -> None:
    with pytest.raises(ValueError):
        crypto.parse_encryption_key("0" * 64)

    # Encrypt >64 KB so decryption would otherwise succeed if no size cap exists
    oversized_payload = crypto.encrypt_json(
        {"blob": "A" * (65 * 1024)}, key_override=TEST_KEY_B64
    )
    raw_ct_len = len(base64.b64decode(oversized_payload["encryptedTokens"]))
    assert raw_ct_len > 64 * 1024

    with pytest.raises(ValueError):
        crypto.decrypt_json(oversized_payload, key_override=TEST_KEY_B64)


def test_seed_script_enforces_https_or_loopback_and_supports_url_alias(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seed_mod = _load_seed_module()
    auth_calls: list[tuple[str, str]] = []
    post_calls: list[str] = []

    def fake_auth(email: str, password: str) -> str:
        auth_calls.append((email, password))
        return json.dumps({"di_token": "tok", "di_refresh_token": "ref"})

    def fake_post(
        url: str,
        internal_secret: str,
        payload: dict[str, Any] | None = None,
        *,
        timeout: int = 45,
    ) -> tuple[int, str]:
        del internal_secret, payload, timeout
        post_calls.append(url)
        return 200, '{"ok": true}'

    monkeypatch.setenv("GARMIN_PASSWORD", "dummy-pass")
    monkeypatch.setattr(seed_mod, "_authenticate_garmin", fake_auth)
    monkeypatch.setattr(seed_mod, "_post_json", fake_post)

    # Reject non-loopback plaintext HTTP before authenticating or posting
    rc_bad = seed_mod.main(
        [
            "--app-base-url",
            "http://evil-or-remote.example.com",
            "--internal-secret",
            TEST_SECRET,
            "--email",
            "owner@example.com",
        ]
    )
    assert rc_bad != 0
    assert auth_calls == []
    assert post_calls == []

    # Accept HTTPS
    rc_https = seed_mod.main(
        [
            "--app-base-url",
            "https://my-app.vercel.app",
            "--internal-secret",
            TEST_SECRET,
            "--email",
            "owner@example.com",
        ]
    )
    assert rc_https == 0
    assert post_calls[-1] == "https://my-app.vercel.app/api/garmin/tokens"

    # Accept loopback HTTP
    rc_local = seed_mod.main(
        [
            "--app-base-url",
            "http://localhost:3000",
            "--internal-secret",
            TEST_SECRET,
            "--email",
            "owner@example.com",
        ]
    )
    assert rc_local == 0
    assert post_calls[-1] == "http://localhost:3000/api/garmin/tokens"

    # Support --url alias
    rc_alias = seed_mod.main(
        [
            "--url",
            "https://my-app.vercel.app",
            "--internal-secret",
            TEST_SECRET,
            "--email",
            "owner@example.com",
        ]
    )
    assert rc_alias == 0
    assert post_calls[-1] == "https://my-app.vercel.app/api/garmin/tokens"
