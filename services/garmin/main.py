"""Private FastAPI sidecar service for PathFit Garmin Connect syncing.

Vercel Services entrypoint: `main:app` with `root: "services/garmin"`.
All endpoints except `/garmin/health` require `X-PathFit-Internal-Secret`.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
from datetime import date
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator

from crypto import (
    MAX_CIPHERTEXT_BYTES,
    decrypt_json,
    encrypt_json,
    encrypt_rotated_payload,
)
from db import CredentialStore, PostgresCredentialStore
from garmin_adapter import (
    GarminAdapter,
    GarminReauthRequiredError,
    LiveGarminAdapter,
)

INTERNAL_SECRET_HEADER = "X-PathFit-Internal-Secret"
MIN_INTERNAL_SECRET_LENGTH = 16
MAX_B64_CIPHERTEXT_CHARS = 100_000
MAX_B64_META_CHARS = 32
MAX_EMAIL_CHARS = 320
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

SECURITY_HEADERS = {
    "Cache-Control": "no-store, private, max-age=0",
    "Pragma": "no-cache",
    "X-Content-Type-Options": "nosniff",
}


class SyncRequest(BaseModel):
    encryptedTokens: str = Field(max_length=MAX_B64_CIPHERTEXT_CHARS)
    iv: str = Field(max_length=MAX_B64_META_CHARS)
    authTag: str = Field(max_length=MAX_B64_META_CHARS)
    garminEmail: str | None = Field(default=None, max_length=MAX_EMAIL_CHARS)
    localDate: str | None = Field(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")

    @field_validator("localDate")
    @classmethod
    def validate_calendar_date(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if not _ISO_DATE_RE.fullmatch(value):
            raise ValueError("localDate must be YYYY-MM-DD")
        date.fromisoformat(value)
        return value


class TokensUpsertRequest(BaseModel):
    rawTokenDump: Any | None = None
    encryptedTokens: str | None = Field(default=None, max_length=MAX_B64_CIPHERTEXT_CHARS)
    iv: str | None = Field(default=None, max_length=MAX_B64_META_CHARS)
    authTag: str | None = Field(default=None, max_length=MAX_B64_META_CHARS)
    garminEmail: str | None = Field(default=None, max_length=MAX_EMAIL_CHARS)


def require_internal_secret(
    x_pathfit_internal_secret: str | None = Header(
        default=None, alias=INTERNAL_SECRET_HEADER
    ),
) -> None:
    expected = os.environ.get("PATHFIT_INTERNAL_SECRET", "").strip()
    provided = (x_pathfit_internal_secret or "").strip()
    if len(expected) < MIN_INTERNAL_SECRET_LENGTH or not provided:
        raise HTTPException(status_code=401, detail="Unauthorized")
    expected_digest = hashlib.sha256(expected.encode("utf-8")).digest()
    provided_digest = hashlib.sha256(provided.encode("utf-8")).digest()
    if not hmac.compare_digest(provided_digest, expected_digest):
        raise HTTPException(status_code=401, detail="Unauthorized")


def get_garmin_adapter(request: Request) -> GarminAdapter:
    adapter = getattr(request.app.state, "garmin_adapter", None)
    if adapter is None:
        adapter = LiveGarminAdapter()
        request.app.state.garmin_adapter = adapter
    return adapter


def get_credential_store(request: Request) -> CredentialStore:
    store = getattr(request.app.state, "credential_store", None)
    if store is None:
        store = PostgresCredentialStore()
        request.app.state.credential_store = store
    return store


def _decrypt_sync_tokens(encrypted_tokens: str, iv: str, auth_tag: str) -> Any:
    try:
        return decrypt_json(
            {
                "encryptedTokens": encrypted_tokens,
                "iv": iv,
                "authTag": auth_tag,
            }
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=400, detail="Invalid encrypted Garmin token payload"
        ) from exc


def create_app(
    *,
    garmin_adapter: GarminAdapter | None = None,
    credential_store: CredentialStore | None = None,
) -> FastAPI:
    application = FastAPI(
        title="PathFit Garmin Sidecar",
        openapi_url=None,
        docs_url=None,
        redoc_url=None,
    )
    application.state.garmin_adapter = garmin_adapter or LiveGarminAdapter()
    application.state.credential_store = credential_store or PostgresCredentialStore()

    @application.middleware("http")
    async def attach_security_headers(request: Request, call_next: Any) -> Any:
        response = await call_next(request)
        for header, value in SECURITY_HEADERS.items():
            response.headers[header] = value
        return response

    @application.get("/garmin/health")
    def health() -> dict[str, Any]:
        return {"ok": True, "service": "pathfit-garmin"}

    @application.post(
        "/garmin/sync/daily", dependencies=[Depends(require_internal_secret)]
    )
    def sync_daily(
        body: SyncRequest,
        adapter: GarminAdapter = Depends(get_garmin_adapter),
    ) -> JSONResponse:
        token_dump = _decrypt_sync_tokens(body.encryptedTokens, body.iv, body.authTag)
        try:
            result = adapter.fetch_daily(
                token_dump,
                local_date=body.localDate,
                garmin_email=body.garminEmail,
            )
        except GarminReauthRequiredError:
            return JSONResponse(
                status_code=401,
                content={"status": "needs_reauth", "error": "Garmin authentication expired"},
            )

        payload = dict(result.data)
        if result.rotated_token_dump is not None:
            payload["rotatedEncryptedTokens"] = encrypt_rotated_payload(
                result.rotated_token_dump
            )
        return JSONResponse(status_code=200, content=payload)

    @application.post(
        "/garmin/sync/baseline", dependencies=[Depends(require_internal_secret)]
    )
    def sync_baseline(
        body: SyncRequest,
        adapter: GarminAdapter = Depends(get_garmin_adapter),
    ) -> JSONResponse:
        token_dump = _decrypt_sync_tokens(body.encryptedTokens, body.iv, body.authTag)
        try:
            result = adapter.fetch_baseline(
                token_dump,
                local_date=body.localDate,
                garmin_email=body.garminEmail,
            )
        except GarminReauthRequiredError:
            return JSONResponse(
                status_code=401,
                content={"status": "needs_reauth", "error": "Garmin authentication expired"},
            )

        payload = dict(result.data)
        if result.rotated_token_dump is not None:
            payload["rotatedEncryptedTokens"] = encrypt_rotated_payload(
                result.rotated_token_dump
            )
        return JSONResponse(status_code=200, content=payload)

    @application.post(
        "/garmin/tokens", dependencies=[Depends(require_internal_secret)]
    )
    def upsert_tokens(
        body: TokensUpsertRequest,
        store: CredentialStore = Depends(get_credential_store),
    ) -> dict[str, Any]:
        if body.rawTokenDump is not None:
            try:
                serialized = json.dumps(
                    body.rawTokenDump, separators=(",", ":"), ensure_ascii=False
                ).encode("utf-8")
            except (TypeError, ValueError) as exc:
                raise HTTPException(
                    status_code=400, detail="Invalid Garmin token dump"
                ) from exc
            if len(serialized) > MAX_CIPHERTEXT_BYTES:
                raise HTTPException(
                    status_code=400, detail="Garmin token dump exceeds maximum size"
                )
            try:
                encrypted = encrypt_json(body.rawTokenDump)
            except ValueError as exc:
                raise HTTPException(
                    status_code=400, detail="Failed to encrypt Garmin token payload"
                ) from exc
            encrypted_tokens = encrypted["encryptedTokens"]
            iv = encrypted["iv"]
            auth_tag = encrypted["authTag"]
        elif body.encryptedTokens and body.iv and body.authTag:
            _decrypt_sync_tokens(body.encryptedTokens, body.iv, body.authTag)
            encrypted_tokens = body.encryptedTokens
            iv = body.iv
            auth_tag = body.authTag
        else:
            raise HTTPException(
                status_code=400,
                detail="Provide either rawTokenDump or encryptedTokens/iv/authTag",
            )

        updated_at = store.upsert_garmin_credentials(
            encrypted_tokens=encrypted_tokens,
            iv=iv,
            auth_tag=auth_tag,
            garmin_email=body.garminEmail,
        )
        return {"ok": True, "status": "connected", "updatedAt": updated_at}

    return application


app = create_app()
