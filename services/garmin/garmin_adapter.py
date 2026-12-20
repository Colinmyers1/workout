"""Injectable Garmin Connect adapter with strictly in-memory token hydration.

Compatible with `garminconnect>=0.3.0` native `di_token`/`di_refresh_token`
tokenstore JSON strings (via `Garmin.login(tokenstore=...)` and `client.dumps()`),
never reading or writing `~/.garth` or any local token directory.

Also detects auth expiry (HTTP 401/403, `GarminConnectAuthenticationError`,
`GarthHTTPError`) and maps it to `GarminReauthRequiredError`.
"""

from __future__ import annotations

import base64
import json
import logging
import os
import warnings
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable, Protocol
from zoneinfo import ZoneInfo

import httpx
import requests

from garminconnect import (
    Garmin,
    GarminConnectAuthenticationError,
    GarminConnectConnectionError,
    GarminConnectNotFoundError,
    GarminConnectTooManyRequestsError,
)

with warnings.catch_warnings():
    warnings.simplefilter("ignore", DeprecationWarning)
    try:
        from garth.exc import GarthHTTPError
    except Exception:  # pragma: no cover - optional fallback if garth absent
        GarthHTTPError = None  # type: ignore[assignment,misc]

logger = logging.getLogger(__name__)

GRAMS_PER_LB = 453.59237
DEFAULT_TZ = "America/New_York"

_STRENGTH_KEYWORDS = (
    "strength",
    "weight_training",
    "weights",
    "resistance",
    "bodyweight",
    "calisthenics",
    "functional_strength",
    "crossfit",
)
_MOBILITY_KEYWORDS = (
    "yoga",
    "pilates",
    "stretch",
    "mobility",
    "breathwork",
    "flexibility",
    "foam_roll",
)
_CARDIO_KEYWORDS = (
    "running",
    "run",
    "treadmill",
    "trail",
    "track",
    "cycling",
    "bike",
    "biking",
    "virtual_ride",
    "spinning",
    "walking",
    "walk",
    "hiking",
    "hike",
    "swim",
    "rowing",
    "row",
    "elliptical",
    "stair",
    "cardio",
    "hiit",
    "aerobic",
    "jump_rope",
    "dance",
    "kickbox",
    "boxing",
    "tennis",
    "pickleball",
    "basketball",
    "soccer",
    "skating",
    "ski",
    "kayak",
    "paddle",
)


class GarminReauthRequiredError(Exception):
    """Raised when Garmin rejects the session token (401/403 or auth expiry)."""


@dataclass
class AdapterSyncResult:
    data: dict[str, Any]
    rotated_token_dump: Any | None = None


class GarminAdapter(Protocol):
    def fetch_daily(
        self,
        token_dump: Any,
        *,
        local_date: str | None = None,
        garmin_email: str | None = None,
    ) -> AdapterSyncResult: ...

    def fetch_baseline(
        self,
        token_dump: Any,
        *,
        local_date: str | None = None,
        garmin_email: str | None = None,
    ) -> AdapterSyncResult: ...


def _get_timezone() -> ZoneInfo:
    tz_name = os.environ.get("PATHFIT_TZ", "").strip() or DEFAULT_TZ
    try:
        return ZoneInfo(tz_name)
    except Exception:
        return ZoneInfo(DEFAULT_TZ)


def _resolve_local_date(local_date: str | None) -> date:
    if local_date:
        return date.fromisoformat(local_date[:10])
    return datetime.now(_get_timezone()).date()


def _extract_status_code(exc: BaseException) -> int | None:
    resp = getattr(exc, "response", None)
    if resp is not None:
        code = getattr(resp, "status_code", None)
        if isinstance(code, int):
            return code
    err = getattr(exc, "error", None)
    if err is not None:
        err_resp = getattr(err, "response", None)
        if err_resp is not None:
            code = getattr(err_resp, "status_code", None)
            if isinstance(code, int):
                return code
    status = getattr(exc, "status_code", None)
    if isinstance(status, int):
        return status
    return None


def is_auth_error(exc: BaseException) -> bool:
    """Return True if an exception (or its cause chain) indicates 401/403 auth expiry."""
    seen: set[int] = set()
    cur: BaseException | None = exc
    while cur is not None and id(cur) not in seen:
        seen.add(id(cur))
        if isinstance(cur, GarminConnectAuthenticationError):
            return True
        if GarthHTTPError is not None and isinstance(cur, GarthHTTPError):
            status = _extract_status_code(cur)
            if status in (401, 403) or status is None:
                msg = str(cur).lower()
                if status in (401, 403) or "401" in msg or "403" in msg or "unauth" in msg:
                    return True
        if isinstance(
            cur,
            (
                GarminConnectConnectionError,
                requests.exceptions.HTTPError,
                httpx.HTTPStatusError,
            ),
        ):
            if _extract_status_code(cur) in (401, 403):
                return True
        cur = cur.__cause__ or cur.__context__
    return False


def _is_legacy_garth_dump(token_dump: Any) -> bool:
    if isinstance(token_dump, dict):
        return "oauth1_token" in token_dump or "oauth2_token" in token_dump
    if isinstance(token_dump, list) and len(token_dump) == 2:
        return True
    if isinstance(token_dump, str):
        stripped = token_dump.strip()
        if not stripped or stripped.startswith("{"):
            return False
        if stripped.startswith("["):
            return True
        try:
            decoded = base64.b64decode(stripped, validate=True).decode("utf-8")
            parsed = json.loads(decoded)
            return isinstance(parsed, list) and len(parsed) == 2
        except Exception:
            return False
    return False


def _normalize_token_json(token_dump: Any) -> tuple[str, Any]:
    """Return `(token_json_str, comparable_snapshot)` without logging secrets."""
    if isinstance(token_dump, str):
        stripped = token_dump.strip()
        if not stripped:
            raise GarminReauthRequiredError("Empty Garmin token dump")
        try:
            parsed = json.loads(stripped)
            return stripped, parsed
        except json.JSONDecodeError:
            return stripped, stripped
    if isinstance(token_dump, dict):
        return json.dumps(token_dump, separators=(",", ":")), token_dump
    raise GarminReauthRequiredError("Unsupported Garmin token dump format")


def _safe_float(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _safe_int(value: Any) -> int | None:
    num = _safe_float(value)
    if num is None:
        return None
    return int(round(num))


def _grams_to_lbs(grams: Any) -> float | None:
    val = _safe_float(grams)
    if val is None or val <= 0:
        return None
    return round(val / GRAMS_PER_LB, 1)


def _extract_sleep_hours(sleep_data: Any) -> float | None:
    if not isinstance(sleep_data, dict):
        return None
    dto = sleep_data.get("dailySleepDTO")
    if isinstance(dto, dict):
        secs = _safe_float(dto.get("sleepTimeSeconds"))
        if secs is not None and secs > 0:
            return round(secs / 3600.0, 2)
    secs = _safe_float(sleep_data.get("sleepTimeSeconds"))
    if secs is not None and secs > 0:
        return round(secs / 3600.0, 2)
    return None


def _extract_hrv_pair(hrv_data: Any) -> tuple[float | None, float | None]:
    if not isinstance(hrv_data, dict):
        return None, None
    summary = hrv_data.get("hrvSummary")
    if not isinstance(summary, dict):
        summary = hrv_data
    overnight = _safe_float(summary.get("lastNightAvg"))
    baseline_val: float | None = None
    baseline = summary.get("baseline")
    if isinstance(baseline, dict):
        low = _safe_float(baseline.get("balancedLow"))
        high = _safe_float(baseline.get("balancedUpper"))
        if low is not None and high is not None:
            baseline_val = round((low + high) / 2.0, 1)
        elif _safe_float(baseline.get("markerValue")) is not None:
            baseline_val = round(float(baseline["markerValue"]), 1)
    if baseline_val is None:
        weekly = _safe_float(summary.get("weeklyAvg"))
        if weekly is not None:
            baseline_val = round(weekly, 1)
    return (round(overnight, 1) if overnight is not None else None), baseline_val


def _extract_baseline_hrv_from_range(hrv_range: Any) -> tuple[float | None, int]:
    if not isinstance(hrv_range, dict):
        return None, 0
    summaries = hrv_range.get("hrvSummaries")
    if not isinstance(summaries, list):
        _, single_baseline = _extract_hrv_pair(hrv_range)
        return single_baseline, (1 if single_baseline is not None else 0)
    values: list[float] = []
    for item in summaries:
        if not isinstance(item, dict):
            continue
        overnight, baseline = _extract_hrv_pair(item)
        if baseline is not None:
            values.append(baseline)
        elif overnight is not None:
            values.append(overnight)
    if not values:
        return None, 0
    return round(sum(values) / len(values), 1), len(values)


def _extract_resting_hr_from_stats(stats: Any) -> int | None:
    if not isinstance(stats, dict):
        return None
    rhr = _safe_int(stats.get("restingHeartRate"))
    if rhr is not None and rhr > 0:
        return rhr
    return None


def _extract_resting_hr_from_rhr_day(rhr_data: Any) -> int | None:
    if not isinstance(rhr_data, dict):
        return None
    all_metrics = rhr_data.get("allMetrics")
    if isinstance(all_metrics, dict):
        metrics_map = all_metrics.get("metricsMap")
        if isinstance(metrics_map, dict):
            series = metrics_map.get("WELLNESS_RESTING_HEART_RATE")
            if isinstance(series, list):
                for entry in series:
                    if isinstance(entry, dict):
                        val = _safe_int(entry.get("value"))
                        if val is not None and val > 0:
                            return val
    return _safe_int(rhr_data.get("restingHeartRate"))


def _extract_resting_hr_values_from_daily(rhr_daily: Any) -> list[int]:
    if not isinstance(rhr_daily, list):
        return []
    values: list[int] = []
    for item in rhr_daily:
        if not isinstance(item, dict):
            continue
        val = _safe_int(item.get("value"))
        if val is None:
            val = _safe_int(item.get("restingHeartRate"))
        if val is not None and val > 0:
            values.append(val)
    return values


def _compute_who_minutes(moderate: Any, vigorous: Any) -> int | None:
    mod = _safe_float(moderate)
    vig = _safe_float(vigorous)
    if mod is None and vig is None:
        return None
    return int(round((mod or 0.0) + 2.0 * (vig or 0.0)))


def _extract_weekly_intensity_minutes(
    weekly_data: Any,
    fallback_daily: Any = None,
    fallback_stats: Any = None,
) -> int | None:
    if isinstance(weekly_data, list) and weekly_data:
        latest = weekly_data[-1]
        if isinstance(latest, dict):
            who = _compute_who_minutes(
                latest.get("moderateValue"), latest.get("vigorousValue")
            )
            if who is not None:
                return who
    if isinstance(fallback_daily, dict):
        who = _compute_who_minutes(
            fallback_daily.get("weeklyModerate"),
            fallback_daily.get("weeklyVigorous"),
        )
        if who is not None:
            return who
        who = _compute_who_minutes(
            fallback_daily.get("moderateIntensityMinutes"),
            fallback_daily.get("vigorousIntensityMinutes"),
        )
        if who is not None:
            return who
    if isinstance(fallback_stats, dict):
        return _compute_who_minutes(
            fallback_stats.get("moderateIntensityMinutes"),
            fallback_stats.get("vigorousIntensityMinutes"),
        )
    return None


def _extract_latest_weight_lbs(weight_data: Any) -> float | None:
    if not isinstance(weight_data, dict):
        return None
    direct = _grams_to_lbs(weight_data.get("weight"))
    if direct is not None:
        return direct
    entries = weight_data.get("dateWeightList")
    if isinstance(entries, list):
        for entry in reversed(entries):
            if isinstance(entry, dict):
                lbs = _grams_to_lbs(entry.get("weight"))
                if lbs is not None:
                    return lbs
    total_avg = weight_data.get("totalAverage")
    if isinstance(total_avg, dict):
        return _grams_to_lbs(total_avg.get("weight"))
    return None


def _extract_daily_weights_lbs(weight_series: Any) -> list[float]:
    if not isinstance(weight_series, list):
        return []
    out: list[float] = []
    for entry in weight_series:
        if not isinstance(entry, dict):
            continue
        lbs = _grams_to_lbs(entry.get("weight"))
        if lbs is None:
            lbs = _grams_to_lbs(entry.get("averageWeight"))
        if lbs is not None:
            out.append(lbs)
    return out


def _extract_vo2_max(max_metrics: Any) -> tuple[float | None, str | None]:
    candidates: list[dict[str, Any]] = []
    if isinstance(max_metrics, dict):
        candidates.append(max_metrics)
    elif isinstance(max_metrics, list):
        candidates.extend([item for item in max_metrics if isinstance(item, dict)])
    for item in reversed(candidates):
        for sport in ("generic", "cycling"):
            block = item.get(sport)
            if isinstance(block, dict):
                val = _safe_float(block.get("vo2MaxPreciseValue"))
                if val is None:
                    val = _safe_float(block.get("vo2MaxValue"))
                if val is not None and val > 0:
                    return round(val, 1), sport
        val = _safe_float(item.get("vo2MaxPreciseValue")) or _safe_float(
            item.get("vo2MaxValue")
        )
        if val is not None and val > 0:
            return round(val, 1), "direct"
    return None, None


def map_activity_category(raw_activity: dict[str, Any]) -> str:
    activity_type = raw_activity.get("activityType")
    type_key = ""
    if isinstance(activity_type, dict):
        type_key = str(activity_type.get("typeKey") or "").lower()
    name = str(raw_activity.get("activityName") or "").lower()
    haystack = f"{type_key} {name}"

    if any(kw in type_key for kw in _STRENGTH_KEYWORDS) or "strength" in name:
        return "strength"
    if any(kw in type_key for kw in _MOBILITY_KEYWORDS):
        return "mobility"
    if any(kw in type_key for kw in _CARDIO_KEYWORDS):
        return "cardio"
    if any(kw in haystack for kw in ("yoga", "pilates", "mobility", "stretch")):
        return "mobility"
    if any(kw in haystack for kw in ("run", "walk", "cycle", "bike", "swim", "row", "hiit")):
        return "cardio"
    return "other"


def _normalize_timestamp(start_gmt: Any, start_local: Any) -> str | None:
    if isinstance(start_gmt, str) and start_gmt.strip():
        raw = start_gmt.strip().replace(" ", "T")
        if raw.endswith("Z") or "+" in raw[10:]:
            return raw
        return f"{raw}Z"
    if isinstance(start_local, str) and start_local.strip():
        raw = start_local.strip().replace(" ", "T")
        try:
            naive = datetime.fromisoformat(raw)
            if naive.tzinfo is None:
                return (
                    naive.replace(tzinfo=_get_timezone())
                    .astimezone(timezone.utc)
                    .isoformat()
                    .replace("+00:00", "Z")
                )
            return naive.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        except ValueError:
            return raw
    return None


def _normalize_activity(raw: dict[str, Any], fallback_date: str) -> dict[str, Any] | None:
    act_id = raw.get("activityId")
    if act_id is None or act_id == "":
        return None
    start_local = raw.get("startTimeLocal")
    start_local_str = start_local.strip() if isinstance(start_local, str) else None
    local_date = (
        start_local_str[:10]
        if start_local_str and len(start_local_str) >= 10
        else fallback_date
    )
    duration_sec = _safe_int(raw.get("duration")) or 0
    avg_hr = _safe_int(raw.get("averageHR"))
    if avg_hr is not None and avg_hr <= 0:
        avg_hr = None
    calories = _safe_int(raw.get("calories"))
    if calories is not None and calories < 0:
        calories = None
    name = raw.get("activityName")
    return {
        "garminActivityId": str(act_id),
        "localDate": local_date,
        "startedAt": _normalize_timestamp(raw.get("startTimeGMT"), start_local_str),
        "startTimeLocal": start_local_str,
        "category": map_activity_category(raw),
        "durationSec": max(0, duration_sec),
        "avgHr": avg_hr,
        "calories": calories,
        "name": str(name) if name else None,
    }


def _default_client_factory() -> Garmin:
    return Garmin()


class LiveGarminAdapter:
    """Fetches daily and 30-day baseline metrics from Garmin Connect in memory."""

    def __init__(self, client_factory: Callable[[], Any] | None = None) -> None:
        self._client_factory = client_factory or _default_client_factory

    def _hydrate_client(self, token_dump: Any) -> tuple[Any, Any]:
        if _is_legacy_garth_dump(token_dump):
            client = self._client_factory()
            garth_client = getattr(client, "garth", None)
            if garth_client is not None and hasattr(garth_client, "loads"):
                raw_str = (
                    token_dump
                    if isinstance(token_dump, str)
                    else json.dumps(token_dump, separators=(",", ":"))
                )
                try:
                    garth_client.loads(raw_str)
                except Exception as exc:
                    raise GarminReauthRequiredError(
                        f"Failed to hydrate legacy garth tokens: {exc}"
                    ) from exc
                before_snapshot = (
                    garth_client.dumps() if hasattr(garth_client, "dumps") else raw_str
                )
                return client, before_snapshot
            raise GarminReauthRequiredError(
                "Legacy garth OAuth tokens are not supported by garminconnect>=0.3; "
                "re-run scripts/garmin-auth-seed.py to mint fresh tokens."
            )

        token_json_str, before_snapshot = _normalize_token_json(token_dump)
        client = self._client_factory()
        try:
            client.login(tokenstore=token_json_str)
        except Exception as exc:
            if is_auth_error(exc):
                raise GarminReauthRequiredError(
                    f"Garmin authentication expired: {exc}"
                ) from exc
            raise GarminReauthRequiredError(
                f"Failed to hydrate Garmin session tokens: {exc}"
            ) from exc
        return client, before_snapshot

    def _check_rotation(self, client: Any, before_snapshot: Any) -> str | None:
        inner_client = getattr(client, "client", None)
        dumper = getattr(inner_client, "dumps", None)
        if not callable(dumper):
            garth_client = getattr(client, "garth", None)
            dumper = getattr(garth_client, "dumps", None)
        if not callable(dumper):
            return None
        try:
            after_dump = dumper()
        except Exception:
            return None
        if not isinstance(after_dump, str) or not after_dump.strip():
            return None
        try:
            after_parsed = json.loads(after_dump)
        except json.JSONDecodeError:
            after_parsed = after_dump
        if after_parsed != before_snapshot:
            return after_dump
        return None

    def _safe_call(self, label: str, fn: Callable[..., Any], *args: Any) -> Any:
        try:
            return fn(*args)
        except GarminConnectNotFoundError:
            return None
        except GarminConnectTooManyRequestsError:
            raise
        except Exception as exc:
            if is_auth_error(exc):
                raise GarminReauthRequiredError(
                    f"Garmin authentication expired during {label}: {exc}"
                ) from exc
            logger.warning("Optional Garmin fetch %s failed: %s", label, type(exc).__name__)
            return None

    def fetch_daily(
        self,
        token_dump: Any,
        *,
        local_date: str | None = None,
        garmin_email: str | None = None,
    ) -> AdapterSyncResult:
        del garmin_email  # unused; identity is inside the hydrated token
        target = _resolve_local_date(local_date)
        date_str = target.isoformat()
        week_start = (target - timedelta(days=target.weekday())).isoformat()
        activities_start = (target - timedelta(days=2)).isoformat()

        client, before_snapshot = self._hydrate_client(token_dump)

        sleep_data = self._safe_call("get_sleep_data", client.get_sleep_data, date_str)
        hrv_data = self._safe_call("get_hrv_data", client.get_hrv_data, date_str)
        stats_data = self._safe_call("get_stats", client.get_stats, date_str)
        rhr_day = self._safe_call("get_rhr_day", client.get_rhr_day, date_str)
        weekly_intensity = self._safe_call(
            "get_weekly_intensity_minutes",
            client.get_weekly_intensity_minutes,
            week_start,
            date_str,
        )
        daily_intensity = None
        if not weekly_intensity:
            daily_intensity = self._safe_call(
                "get_intensity_minutes_data",
                client.get_intensity_minutes_data,
                date_str,
            )
        weight_data = self._safe_call(
            "get_latest_weight", client.get_latest_weight, date_str
        )
        max_metrics = self._safe_call(
            "get_max_metrics_latest", client.get_max_metrics_latest, date_str
        )
        raw_activities = self._safe_call(
            "get_activities_by_date",
            client.get_activities_by_date,
            activities_start,
            date_str,
        )

        sleep_hours = _extract_sleep_hours(sleep_data)
        hrv, baseline_hrv = _extract_hrv_pair(hrv_data)
        resting_hr = _extract_resting_hr_from_stats(stats_data)
        if resting_hr is None:
            resting_hr = _extract_resting_hr_from_rhr_day(rhr_day)
        weekly_intensity_mins = _extract_weekly_intensity_minutes(
            weekly_intensity, fallback_daily=daily_intensity, fallback_stats=stats_data
        )
        weight_lbs = _extract_latest_weight_lbs(weight_data)
        vo2_max, _ = _extract_vo2_max(max_metrics)

        activities: list[dict[str, Any]] = []
        if isinstance(raw_activities, list):
            for raw in raw_activities:
                if isinstance(raw, dict):
                    normalized = _normalize_activity(raw, date_str)
                    if normalized is not None:
                        activities.append(normalized)

        rotated = self._check_rotation(client, before_snapshot)
        return AdapterSyncResult(
            data={
                "localDate": date_str,
                "sleepHours": sleep_hours,
                "hrv": hrv,
                "baselineHrv": baseline_hrv,
                "restingHr": resting_hr,
                "weeklyIntensityMins": weekly_intensity_mins,
                "weightLbs": weight_lbs,
                "vo2Max": vo2_max,
                "activities": activities,
            },
            rotated_token_dump=rotated,
        )

    def fetch_baseline(
        self,
        token_dump: Any,
        *,
        local_date: str | None = None,
        garmin_email: str | None = None,
    ) -> AdapterSyncResult:
        del garmin_email
        target = _resolve_local_date(local_date)
        end_str = target.isoformat()
        start_str = (target - timedelta(days=29)).isoformat()

        client, before_snapshot = self._hydrate_client(token_dump)

        weight_series = self._safe_call(
            "get_daily_last_weight",
            client.get_daily_last_weight,
            start_str,
            end_str,
        )
        latest_weight = self._safe_call(
            "get_latest_weight", client.get_latest_weight, end_str
        )
        max_metrics = self._safe_call(
            "get_max_metrics_latest", client.get_max_metrics_latest, end_str
        )
        rhr_daily = self._safe_call(
            "get_rhr_daily", client.get_rhr_daily, start_str, end_str
        )
        stats_data = self._safe_call("get_stats", client.get_stats, end_str)
        weekly_intensity = self._safe_call(
            "get_weekly_intensity_minutes",
            client.get_weekly_intensity_minutes,
            start_str,
            end_str,
        )
        hrv_range = self._safe_call(
            "get_hrv_data_range", client.get_hrv_data_range, start_str, end_str
        )
        hrv_today = None
        if hrv_range is None:
            hrv_today = self._safe_call("get_hrv_data", client.get_hrv_data, end_str)
        raw_activities = self._safe_call(
            "get_activities_by_date",
            client.get_activities_by_date,
            start_str,
            end_str,
        )

        weights = _extract_daily_weights_lbs(weight_series)
        if weights:
            weight_lbs = round(sum(weights) / len(weights), 1)
        else:
            weight_lbs = _extract_latest_weight_lbs(latest_weight)

        vo2_max, vo2_source = _extract_vo2_max(max_metrics)

        rhr_values = _extract_resting_hr_values_from_daily(rhr_daily)
        if rhr_values:
            resting_hr = int(round(sum(rhr_values) / len(rhr_values)))
        else:
            resting_hr = _extract_resting_hr_from_stats(stats_data)

        intensity_weeks: list[int] = []
        if isinstance(weekly_intensity, list):
            for week in weekly_intensity:
                if isinstance(week, dict):
                    who = _compute_who_minutes(
                        week.get("moderateValue"), week.get("vigorousValue")
                    )
                    if who is not None:
                        intensity_weeks.append(who)
        avg_weekly_intensity_mins = (
            int(round(sum(intensity_weeks) / len(intensity_weeks)))
            if intensity_weeks
            else None
        )

        if hrv_range is not None:
            baseline_hrv, hrv_sample_count = _extract_baseline_hrv_from_range(hrv_range)
        else:
            _, baseline_hrv = _extract_hrv_pair(hrv_today)
            hrv_sample_count = 1 if baseline_hrv is not None else 0

        category_counts: dict[str, int] = {}
        recent_activities_count = 0
        if isinstance(raw_activities, list):
            for act in raw_activities:
                if isinstance(act, dict):
                    recent_activities_count += 1
                    cat = map_activity_category(act)
                    category_counts[cat] = category_counts.get(cat, 0) + 1

        benchmarks_json = {
            "windowStart": start_str,
            "windowEnd": end_str,
            "windowDays": 30,
            "weightSampleCount": len(weights),
            "restingHrSampleCount": len(rhr_values),
            "hrvSampleCount": hrv_sample_count,
            "intensityWeeksCount": len(intensity_weeks),
            "vo2MaxSource": vo2_source,
            "recentActivitiesCount": recent_activities_count,
            "activityCategoryCounts": category_counts,
        }

        rotated = self._check_rotation(client, before_snapshot)
        return AdapterSyncResult(
            data={
                "capturedAt": end_str,
                "weightLbs": weight_lbs,
                "vo2Max": vo2_max,
                "restingHr": resting_hr,
                "avgWeeklyIntensityMins": avg_weekly_intensity_mins,
                "baselineHrv": baseline_hrv,
                "benchmarksJson": benchmarks_json,
            },
            rotated_token_dump=rotated,
        )


DefaultGarminAdapter = LiveGarminAdapter
