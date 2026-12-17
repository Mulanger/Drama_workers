from __future__ import annotations

import ipaddress
from urllib.parse import parse_qs, unquote, urlparse


class ValidationError(ValueError):
    pass


def validate_public_https_url(url: str) -> None:
    parsed = urlparse(url)
    if parsed.scheme != "https":
        raise ValidationError("source URL must use https")
    if parsed.username or parsed.password:
        raise ValidationError("source URL must not include credentials")
    host = parsed.hostname
    if host is None or host == "":
        raise ValidationError("source URL is missing a host")
    lowered = host.lower().rstrip(".")
    if lowered == "localhost" or lowered.endswith(".local") or lowered.endswith(".localhost"):
        raise ValidationError("source URL host is not public")
    try:
        address = ipaddress.ip_address(lowered)
    except ValueError:
        address = None
    if address is not None and (
        address.is_private
        or address.is_loopback
        or address.is_link_local
        or address.is_reserved
        or address.is_multicast
        or address.is_unspecified
    ):
        raise ValidationError("source URL host is not public")


def validate_presigned_put(url: str) -> None:
    parsed = urlparse(url)
    if parsed.scheme != "https":
        raise ValidationError("upload URL must use https")
    if parsed.username or parsed.password:
        raise ValidationError("upload URL must not include credentials")
    path = unquote(parsed.path)
    if "/staging/" not in path:
        raise ValidationError("upload URL must write under staging/")
    query = parse_qs(parsed.query, keep_blank_values=False)
    if "X-Amz-Algorithm" not in query or "X-Amz-Signature" not in query:
        raise ValidationError("upload URL is missing a SigV4 signature")
    raw_expires = query.get("X-Amz-Expires", ["0"])[0]
    try:
        expires = int(raw_expires)
    except ValueError as exc:
        raise ValidationError("upload URL expiry is invalid") from exc
    if expires <= 0 or expires > 3600:
        raise ValidationError("upload URL must expire within 60 minutes")


def redact_url(url: str) -> str:
    parsed = urlparse(url)
    if parsed.query:
        return parsed._replace(query="[REDACTED]").geturl()
    return url
