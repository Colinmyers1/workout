"""Private FastAPI sidecar service for PathFit Garmin Connect syncing.

Vercel Services entrypoint: `main:app` with `root: "services/garmin"`.
All endpoints except `/garmin/health` require `X-PathFit-Internal-Secret`.
"""

from __future__ import annotations

import hmac
import os
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from crypto import (
    decrypt_json,
    encrypt_json,
    encrypt_rotated_payload,
    validate_encrypted_fields,
)
from db import CredentialStore, PostgresCredentialStore
from garmin_adapter import (
    GarminAdapter,
    GarminReauthRequiredError,
    LiveGarminAdapter,
)

INTERNAL_SECRET_HEADER = "X-PathFit-Internal-Secret"


class SyncRequest(BaseModel):
    encryptedTokens: str
    iv: str
    authTag: str
    garminEmail: str | None = None
    localDate: str | None = None


class TokensUpsertRequest(BaseModel):
    rawTokenDump: Any | None = None
    encryptedTokens: str | None = None
    iv: str | None = None
    authTag: str | None = None
    garminEmail: str | None = None


def require_internal_secret(
    x_pathfit_internal_secret: str | None = Header(
        default=None, alias=INTERNAL_SECRET_HEADER
    ),
) -> None:
    expected = os.environ.get("PATHFIT_INTERNAL_SECRET", "").strip()
    provided = (x_pathfit_internal_secret or "").strip()
    if not expected or not provided:
        raise HTTPException(status_code=401, detail="Unauthorized")
    if not hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8")):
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


def _decrypt_sync_tokens(body: SyncRequest) -> Any:
    try:
        return decrypt_json(
            {
                "encryptedTokens": body.encryptedTokens,
                "iv": body.iv,
                "authTag": body.authTag,
            }
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=400, detail=f"Invalid encrypted Garmin token payload: {exc}"
        ) from exc


def create_app(
    *,
    garmin_adapter: GarminAdapter | None = None,
    credential_store: CredentialStore | None = None,
) -> FastAPI:
    application = FastAPI(title="PathFit Garmin Sidecar", docs_url=None, redoc_url=None)
    application.state.garmin_adapter = garmin_adapter or LiveGarminAdapter()
    application.state.credential_store = credential_store or PostgresCredentialStore()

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
        token_dump = _decrypt_sync_tokens(body)
        try:
            result = adapter.fetch_daily(
                token_dump,
                local_date=body.localDate,
                garmin_email=body.garminEmail,
            )
        except GarminReauthRequiredError as exc:
            return JSONResponse(
                status_code=401,
                content={"status": "needs_reauth", "error": str(exc)},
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
        token_dump = _decrypt_sync_tokens(body)
        try:
            result = adapter.fetch_baseline(
                token_dump,
                local_date=body.localDate,
                garmin_email=body.garminEmail,
            )
        except GarminReauthRequiredError as exc:
            return JSONResponse(
                status_code=401,
                content={"status": "needs_reauth", "error": str(exc)},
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
                encrypted = encrypt_json(body.rawTokenDump)
            except ValueError as exc:
                raise HTTPException(
                    status_code=400, detail=f"Failed to encrypt token dump: {exc}"
                ) from exc
            encrypted_tokens = encrypted["encryptedTokens"]
            iv = encrypted["iv"]
            auth_tag = encrypted["authTag"]
        elif body.encryptedTokens and body.iv and body.authTag:
            try:
                validate_encrypted_fields(body.encryptedTokens, body.iv, body.authTag)
            except ValueError as exc:
                raise HTTPException(
                    status_code=400,
                    detail=f"Invalid pre-encrypted token fields: {exc}",
                ) from exc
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
