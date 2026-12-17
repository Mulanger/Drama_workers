from __future__ import annotations

import os
from collections.abc import Mapping

FORBIDDEN_ENV_VARS: tuple[str, ...] = (
    "SUPABASE_SERVICE_ROLE_KEY",
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_KEY",
    "TWITCH_CLIENT_ID",
    "TWITCH_CLIENT_SECRET",
    "TWITCH_USER_ACCESS_TOKEN",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "R2_ACCOUNT_ID",
    "R2_BUCKET",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "REVALIDATE_SECRET",
    "RADAR_ADMIN_TOKEN",
    "DATABASE_URL",
    "VAULT_TOKEN",
    "VAULT_ADDR",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
)


class ZeroKeyViolation(RuntimeError):
    def __init__(self, names: list[str]) -> None:
        self.names = names
        joined = ", ".join(names)
        super().__init__(
            "Bot B refused to start because forbidden environment variables are set: " + joined
        )


def forbidden_names(env: Mapping[str, str]) -> list[str]:
    present: list[str] = []
    for name in FORBIDDEN_ENV_VARS:
        value = env.get(name, "")
        if value.strip():
            present.append(name)
    return present


def assert_zero_keys(env: Mapping[str, str] | None = None) -> None:
    source = env if env is not None else os.environ
    names = forbidden_names(source)
    if names:
        raise ZeroKeyViolation(names)
