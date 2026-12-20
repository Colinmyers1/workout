from __future__ import annotations

import base64
import json
import sys
import warnings
from pathlib import Path
from typing import Any

import pytest
import requests
from fastapi.testclient import TestClient
from garminconnect import (
    GarminConnectAuthenticationError,
    GarminConnectConnectionError,
    GarminConnectNotFoundError,
)

with warnings.catch_warnings():
    warnings.simplefilter("ignore", DeprecationWarning)
    from garth.exc import GarthHTTPError

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

import crypto  # noqa: E402
from garmin_adapter import (  # noqa: E402
    AdapterSyncResult,
    GarminReauthRequiredError,
    LiveGarminAdapter,
    is_auth_error,
    map_activity_category,
)
from main import create_app  # noqa: E402

TEST_KEY_B64 = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="
TEST_KEY_HEX = "0123456789abcdef0123456789abcdef".encode("ascii").hex()
TEST_IV_B64 = "AAECAwQFBgcICQoL"
TEST_SECRET = "test-pathfit-internal-secret"


class FakeAdapter:
    def __init__(
        self,
        *,
        daily_result: AdapterSyncResult | None = None,
        baseline_result: AdapterSyncResult | None = None,
        error: Exception | None = None,
    ) -> None:
        self.daily_result = daily_result
        self.baseline_result = baseline_result
        self.error = error
        self.calls: list[tuple[str, Any, str | None, str | None]] = []

    def fetch_daily(
        self,
        token_dump: Any,
        *,
        local_date: str | None = None,
        garmin_email: str | None = None,
    ) -> AdapterSyncResult:
        self.calls.append(("daily", token_dump, local_date, garmin_email))
        if self.error is not None:
            raise self.error
        assert self.daily_result is not None
        return self.daily_result

    def fetch_baseline(
        self,
        token_dump: Any,
        *,
        local_date: str | None = None,
        garmin_email: str | None = None,
    ) -> AdapterSyncResult:
        self.calls.append(("baseline", token_dump, local_date, garmin_email))
        if self.error is not None:
            raise self.error
        assert self.baseline_result is not None
        return self.baseline_result


class FakeCredentialStore:
    def __init__(self) -> None:
        self.saved: list[dict[str, Any]] = []

    def upsert_garmin_credentials(
        self,
        *,
        encrypted_tokens: str,
        iv: str,
        auth_tag: str,
        garmin_email: str | None = None,
    ) -> str:
        self.saved.append(
            {
                "encrypted_tokens": encrypted_tokens,
                "iv": iv,
                "auth_tag": auth_tag,
                "garmin_email": garmin_email,
            }
        )
        return "2026-12-20T18:30:00Z"


class FakeInnerClient:
    def __init__(self, dumped: str) -> None:
        self._dumped = dumped

    def dumps(self) -> str:
        return self._dumped


class FakeGarminClient:
    def __init__(
        self,
        *,
        rotated_dump: str | None = None,
        login_error: Exception | None = None,
        sleep_error: Exception | None = None,
    ) -> None:
        self.login_tokenstore: str | None = None
        self._rotated_dump = rotated_dump
        self._login_error = login_error
        self._sleep_error = sleep_error
        self.client = FakeInnerClient(rotated_dump or "")

    def login(self, /, tokenstore: str | None = None) -> tuple[None, None]:
        self.login_tokenstore = tokenstore
        if self._login_error is not None:
            raise self._login_error
        if not self._rotated_dump and tokenstore:
            self.client = FakeInnerClient(tokenstore)
        return None, None

    def get_sleep_data(self, cdate: str) -> dict[str, Any]:
        if self._sleep_error is not None:
            raise self._sleep_error
        return {"dailySleepDTO": {"sleepTimeSeconds": 27000}}

    def get_hrv_data(self, cdate: str) -> dict[str, Any]:
        return {
            "hrvSummary": {
                "lastNightAvg": 62,
                "weeklyAvg": 58,
                "baseline": {"balancedLow": 52, "balancedUpper": 68},
            }
        }

    def get_stats(self, cdate: str) -> dict[str, Any]:
        return {
            "restingHeartRate": 54,
            "moderateIntensityMinutes": 30,
            "vigorousIntensityMinutes": 10,
        }

    def get_rhr_day(self, cdate: str) -> dict[str, Any]:
        return {"allMetrics": {"metricsMap": {"WELLNESS_RESTING_HEART_RATE": [{"value": 55}]}}}

    def get_weekly_intensity_minutes(self, start: str, end: str) -> list[dict[str, Any]]:
        return [
            {"calendarDate": start, "moderateValue": 80, "vigorousValue": 35},
            {"calendarDate": end, "moderateValue": 100, "vigorousValue": 25},
        ]

    def get_intensity_minutes_data(self, cdate: str) -> dict[str, Any]:
        return {"weeklyModerate": 90, "weeklyVigorous": 20}

    def get_latest_weight(self, cdate: str) -> dict[str, Any]:
        return {"weight": 81646.6266}  # 180.0 lbs

    def get_daily_last_weight(self, start: str, end: str) -> list[dict[str, Any]]:
        return [{"weight": 81646.6266}, {"weight": 82553.81134}]  # 180.0, 182.0

    def get_max_metrics_latest(self, cdate: str) -> dict[str, Any]:
        return {"generic": {"vo2MaxPreciseValue": 48.6}}

    def get_rhr_daily(self, start: str, end: str) -> list[dict[str, Any]]:
        return [{"value": 52}, {"value": 56}, {"value": None}]

    def get_hrv_data_range(self, start: str, end: str) -> dict[str, Any]:
        return {
            "hrvSummaries": [
                {"baseline": {"balancedLow": 50, "balancedUpper": 60}},
                {"baseline": {"balancedLow": 54, "balancedUpper": 66}},
            ]
        }

    def get_activities_by_date(self, start: str, end: str) -> list[dict[str, Any]]:
        return [
            {
                "activityId": 123456789,
                "activityName": "Upper Body Dumbbells",
                "activityType": {"typeKey": "strength_training"},
                "startTimeLocal": "2026-12-20 07:15:00",
                "startTimeGMT": "2026-12-20 12:15:00",
                "duration": 1820.4,
                "averageHR": 128.2,
                "calories": 245.7,
            },
            {
                "activityId": 987654321,
                "activityName": "Morning Zone 2 Run",
                "activityType": {"typeKey": "running"},
                "startTimeLocal": "2026-12-19 06:30:00",
                "duration": 2400,
                "averageHR": 146,
                "calories": 410,
            },
        ]


@pytest.fixture(autouse=True)
def env_vars(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GARMIN_TOKEN_ENCRYPTION_KEY", TEST_KEY_B64)
    monkeypatch.setenv("PATHFIT_INTERNAL_SECRET", TEST_SECRET)
    monkeypatch.setenv("PATHFIT_TZ", "America/New_York")


def test_aes_gcm_fixed_cross_language_vector() -> None:
    encrypted = crypto.encrypt_json(
        {"hello": "pathfit", "n": 1},
        key_override=TEST_KEY_B64,
        iv_override=TEST_IV_B64,
    )
    assert encrypted == {
        "encryptedTokens": "VsfTGbV0vY6S/gHfBae3bZIqL6VSnk66XQ==",
        "iv": TEST_IV_B64,
        "authTag": "Lz4uMWj8xCBF2yS2aTKMgA==",
    }
    assert crypto.decrypt_json(encrypted, key_override=TEST_KEY_B64) == {
        "hello": "pathfit",
        "n": 1,
    }
    # Also verify hex key produces identical output byte-for-byte
    encrypted_hex = crypto.encrypt_json(
        {"hello": "pathfit", "n": 1},
        key_override=TEST_KEY_HEX,
        iv_override=TEST_IV_B64,
    )
    assert encrypted_hex == encrypted


def test_aes_gcm_round_trip_and_tamper_rejection() -> None:
    token_str = json.dumps({"di_token": "abc", "di_refresh_token": "xyz"})
    enc = crypto.encrypt_json(token_str)
    assert crypto.decrypt_json(enc) == token_str

    rotated = crypto.encrypt_rotated_payload(token_str)
    assert set(rotated.keys()) == {"ciphertext", "iv", "authTag"}
    assert crypto.decrypt_json(rotated) == token_str

    tampered = dict(enc)
    raw_tag = bytearray(base64.b64decode(tampered["authTag"]))
    raw_tag[0] ^= 0xFF
    tampered["authTag"] = base64.b64encode(bytes(raw_tag)).decode("ascii")
    with pytest.raises(ValueError, match="authentication failed"):
        crypto.decrypt_json(tampered)


def test_health_endpoint_is_public() -> None:
    app = create_app(garmin_adapter=FakeAdapter(), credential_store=FakeCredentialStore())
    client = TestClient(app)
    res = client.get("/garmin/health")
    assert res.status_code == 200
    assert res.json() == {"ok": True, "service": "pathfit-garmin"}


@pytest.mark.parametrize(
    "path,payload",
    [
        ("/garmin/sync/daily", {"encryptedTokens": "AA==", "iv": TEST_IV_B64, "authTag": "AAAAAAAAAAAAAAAAAAAAAA=="}),
        ("/garmin/sync/baseline", {"encryptedTokens": "AA==", "iv": TEST_IV_B64, "authTag": "AAAAAAAAAAAAAAAAAAAAAA=="}),
        ("/garmin/tokens", {"rawTokenDump": {"di_token": "tok"}}),
    ],
)
def test_internal_secret_required(
    path: str, payload: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    app = create_app(garmin_adapter=FakeAdapter(), credential_store=FakeCredentialStore())
    client = TestClient(app)

    assert client.post(path, json=payload).status_code == 401
    assert (
        client.post(
            path,
            json=payload,
            headers={"X-PathFit-Internal-Secret": "wrong-secret"},
        ).status_code
        == 401
    )

    monkeypatch.delenv("PATHFIT_INTERNAL_SECRET", raising=False)
    assert (
        client.post(
            path,
            json=payload,
            headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        ).status_code
        == 401
    )


def test_sync_daily_success_and_rotated_tokens() -> None:
    original_token = json.dumps(
        {"di_token": "old-tok", "di_refresh_token": "old-ref", "di_client_id": "cid"}
    )
    rotated_token = json.dumps(
        {"di_token": "new-tok", "di_refresh_token": "new-ref", "di_client_id": "cid"}
    )
    enc = crypto.encrypt_json(original_token)

    adapter = FakeAdapter(
        daily_result=AdapterSyncResult(
            data={
                "localDate": "2026-12-20",
                "sleepHours": 7.5,
                "hrv": 62.0,
                "baselineHrv": 60.0,
                "restingHr": 54,
                "weeklyIntensityMins": 150,
                "weightLbs": 180.0,
                "vo2Max": 48.6,
                "activities": [
                    {
                        "garminActivityId": "123456789",
                        "localDate": "2026-12-20",
                        "startedAt": "2026-12-20T12:15:00Z",
                        "startTimeLocal": "2026-12-20 07:15:00",
                        "category": "strength",
                        "durationSec": 1820,
                        "avgHr": 128,
                        "calories": 246,
                        "name": "Upper Body Dumbbells",
                    }
                ],
            },
            rotated_token_dump=rotated_token,
        )
    )
    app = create_app(garmin_adapter=adapter, credential_store=FakeCredentialStore())
    client = TestClient(app)

    res = client.post(
        "/garmin/sync/daily",
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json={
            **enc,
            "garminEmail": "owner@example.com",
            "localDate": "2026-12-20",
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["sleepHours"] == 7.5
    assert body["weeklyIntensityMins"] == 150
    assert body["activities"][0]["garminActivityId"] == "123456789"
    assert "rotatedEncryptedTokens" in body
    assert set(body["rotatedEncryptedTokens"].keys()) == {"ciphertext", "iv", "authTag"}
    assert crypto.decrypt_json(body["rotatedEncryptedTokens"]) == rotated_token
    assert adapter.calls == [("daily", original_token, "2026-12-20", "owner@example.com")]


def test_sync_daily_invalid_ciphertext_returns_400() -> None:
    app = create_app(garmin_adapter=FakeAdapter(), credential_store=FakeCredentialStore())
    client = TestClient(app)
    res = client.post(
        "/garmin/sync/daily",
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json={
            "encryptedTokens": "VsfTGbV0vY6S/gHfBae3bZIqL6VSnk66XQ==",
            "iv": TEST_IV_B64,
            "authTag": "AAAAAAAAAAAAAAAAAAAAAA==",
        },
    )
    assert res.status_code == 400


def test_sync_baseline_success() -> None:
    token = json.dumps({"di_token": "tok", "di_refresh_token": "ref", "di_client_id": "cid"})
    enc = crypto.encrypt_json(token)
    adapter = FakeAdapter(
        baseline_result=AdapterSyncResult(
            data={
                "capturedAt": "2026-12-20",
                "weightLbs": 181.0,
                "vo2Max": 48.6,
                "restingHr": 54,
                "avgWeeklyIntensityMins": 150,
                "baselineHrv": 57.5,
                "benchmarksJson": {"windowDays": 30},
            }
        )
    )
    app = create_app(garmin_adapter=adapter, credential_store=FakeCredentialStore())
    client = TestClient(app)
    res = client.post(
        "/garmin/sync/baseline",
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json={**enc, "garminEmail": "owner@example.com", "localDate": "2026-12-20"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["weightLbs"] == 181.0
    assert body["vo2Max"] == 48.6
    assert body["avgWeeklyIntensityMins"] == 150
    assert body["baselineHrv"] == 57.5
    assert "rotatedEncryptedTokens" not in body


@pytest.mark.parametrize("path", ["/garmin/sync/daily", "/garmin/sync/baseline"])
def test_sync_reauth_returns_401_needs_reauth(path: str) -> None:
    enc = crypto.encrypt_json({"di_token": "expired"})
    adapter = FakeAdapter(error=GarminReauthRequiredError("Token expired (401)"))
    app = create_app(garmin_adapter=adapter, credential_store=FakeCredentialStore())
    client = TestClient(app)
    res = client.post(
        path,
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json=enc,
    )
    assert res.status_code == 401
    assert res.json() == {"status": "needs_reauth", "error": "Garmin authentication expired"}


def test_upsert_tokens_raw_and_pre_encrypted() -> None:
    store = FakeCredentialStore()
    app = create_app(garmin_adapter=FakeAdapter(), credential_store=store)
    client = TestClient(app)

    raw_dump = json.dumps({"di_token": "tok-1", "di_refresh_token": "ref-1"})
    res = client.post(
        "/garmin/tokens",
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json={"rawTokenDump": raw_dump, "garminEmail": "owner@example.com"},
    )
    assert res.status_code == 200
    assert res.json()["ok"] is True
    assert res.json()["status"] == "connected"
    assert len(store.saved) == 1
    assert store.saved[0]["garmin_email"] == "owner@example.com"
    decrypted = crypto.decrypt_json(
        {
            "encryptedTokens": store.saved[0]["encrypted_tokens"],
            "iv": store.saved[0]["iv"],
            "authTag": store.saved[0]["auth_tag"],
        }
    )
    assert decrypted == raw_dump

    pre_enc = crypto.encrypt_json({"di_token": "tok-2"})
    res2 = client.post(
        "/garmin/tokens",
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json={**pre_enc, "garminEmail": "owner2@example.com"},
    )
    assert res2.status_code == 200
    assert store.saved[1]["encrypted_tokens"] == pre_enc["encryptedTokens"]

    res3 = client.post(
        "/garmin/tokens",
        headers={"X-PathFit-Internal-Secret": TEST_SECRET},
        json={},
    )
    assert res3.status_code == 400


def test_live_adapter_daily_baseline_rotation_and_auth_mapping() -> None:
    initial_dump = json.dumps(
        {"di_token": "old", "di_refresh_token": "ref", "di_client_id": "cid"}
    )
    rotated_dump = json.dumps(
        {"di_token": "rotated", "di_refresh_token": "ref", "di_client_id": "cid"}
    )
    fake_client = FakeGarminClient(rotated_dump=rotated_dump)
    adapter = LiveGarminAdapter(client_factory=lambda: fake_client)

    daily = adapter.fetch_daily(initial_dump, local_date="2026-12-20")
    assert fake_client.login_tokenstore == initial_dump
    assert daily.data["sleepHours"] == 7.5
    assert daily.data["hrv"] == 62.0
    assert daily.data["baselineHrv"] == 60.0
    assert daily.data["restingHr"] == 54
    assert daily.data["weeklyIntensityMins"] == 150  # 100 + 2 * 25
    assert daily.data["weightLbs"] == 180.0
    assert daily.data["vo2Max"] == 48.6
    assert len(daily.data["activities"]) == 2
    assert daily.data["activities"][0]["category"] == "strength"
    assert daily.data["activities"][0]["startedAt"] == "2026-12-20T12:15:00Z"
    assert daily.data["activities"][1]["category"] == "cardio"
    assert daily.data["activities"][1]["startedAt"] == "2026-12-19T11:30:00Z"
    assert daily.rotated_token_dump == rotated_dump

    baseline = adapter.fetch_baseline(initial_dump, local_date="2026-12-20")
    assert baseline.data["weightLbs"] == 181.0
    assert baseline.data["vo2Max"] == 48.6
    assert baseline.data["restingHr"] == 54
    assert baseline.data["avgWeeklyIntensityMins"] == 150
    assert baseline.data["baselineHrv"] == 57.5
    assert baseline.data["benchmarksJson"]["activityCategoryCounts"] == {
        "strength": 1,
        "cardio": 1,
    }

    # Optional 404 returns None cleanly
    not_found_adapter = LiveGarminAdapter(
        client_factory=lambda: FakeGarminClient(sleep_error=GarminConnectNotFoundError("404"))
    )
    partial = not_found_adapter.fetch_daily(initial_dump, local_date="2026-12-20")
    assert partial.data["sleepHours"] is None
    assert partial.rotated_token_dump is None

    # Auth errors map to GarminReauthRequiredError
    auth_adapter = LiveGarminAdapter(
        client_factory=lambda: FakeGarminClient(
            login_error=GarminConnectAuthenticationError("expired")
        )
    )
    with pytest.raises(GarminReauthRequiredError):
        auth_adapter.fetch_daily(initial_dump, local_date="2026-12-20")

    resp_403 = requests.Response()
    resp_403.status_code = 403
    conn_err = GarminConnectConnectionError("Forbidden")
    conn_err.response = resp_403
    assert is_auth_error(conn_err) is True

    http_401 = requests.HTTPError("401 Unauthorized")
    resp_401 = requests.Response()
    resp_401.status_code = 401
    http_401.response = resp_401
    garth_err = GarthHTTPError(msg="Auth failed", error=http_401)
    assert is_auth_error(garth_err) is True

    legacy_dump = base64.b64encode(json.dumps([{"oauth_token": "a"}, {"access_token": "b"}]).encode()).decode()
    with pytest.raises(GarminReauthRequiredError, match="Legacy garth"):
        LiveGarminAdapter(client_factory=lambda: FakeGarminClient()).fetch_daily(legacy_dump)


def test_map_activity_category() -> None:
    assert map_activity_category({"activityType": {"typeKey": "strength_training"}}) == "strength"
    assert map_activity_category({"activityType": {"typeKey": "yoga"}}) == "mobility"
    assert map_activity_category({"activityType": {"typeKey": "trail_running"}}) == "cardio"
    assert map_activity_category({"activityType": {"typeKey": "golf"}}) == "other"
