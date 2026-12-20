"""Postgres persistence helper for `/garmin/tokens`."""

from __future__ import annotations

import os
from datetime import datetime, timezone
from typing import Protocol


class CredentialStore(Protocol):
    def upsert_garmin_credentials(
        self,
        *,
        encrypted_tokens: str,
        iv: str,
        auth_tag: str,
        garmin_email: str | None = None,
    ) -> str:
        """Persist encrypted Garmin credentials (row id=1) and reset app_state."""
        ...


class PostgresCredentialStore:
    """Stores encrypted Garmin tokens in Postgres using psycopg v3."""

    def __init__(self, database_url: str | None = None) -> None:
        self._database_url = database_url

    def _get_database_url(self) -> str:
        url = (
            self._database_url
            if self._database_url is not None
            else os.environ.get("DATABASE_URL", "")
        ).strip()
        if not url:
            raise RuntimeError("DATABASE_URL is not configured")
        return url

    def upsert_garmin_credentials(
        self,
        *,
        encrypted_tokens: str,
        iv: str,
        auth_tag: str,
        garmin_email: str | None = None,
    ) -> str:
        import psycopg

        database_url = self._get_database_url()
        now = datetime.now(timezone.utc)

        with psycopg.connect(database_url) as conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO app_state (id)
                    VALUES (1)
                    ON CONFLICT (id) DO NOTHING
                    """
                )
                cur.execute(
                    """
                    INSERT INTO garmin_credentials (
                        id, encrypted_tokens, iv, auth_tag, garmin_email, updated_at
                    )
                    VALUES (1, %s, %s, %s, %s, %s)
                    ON CONFLICT (id) DO UPDATE SET
                        encrypted_tokens = EXCLUDED.encrypted_tokens,
                        iv = EXCLUDED.iv,
                        auth_tag = EXCLUDED.auth_tag,
                        garmin_email = EXCLUDED.garmin_email,
                        updated_at = EXCLUDED.updated_at
                    """,
                    (encrypted_tokens, iv, auth_tag, garmin_email, now),
                )
                cur.execute(
                    """
                    UPDATE app_state
                    SET garmin_status = 'connected',
                        garmin_needs_reauth_alerted_at = NULL
                    WHERE id = 1
                    """
                )
            conn.commit()

        return now.isoformat().replace("+00:00", "Z")
