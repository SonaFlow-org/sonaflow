from __future__ import annotations

import ipaddress
from typing import Iterable, Optional

from fastapi import Request


def _clean_ip_candidate(value: str) -> str:
    value = value.strip().strip('"').strip("'")
    if not value or value.lower() == "unknown":
        return ""
    if value.startswith("[") and "]" in value:
        return value[1:value.index("]")]
    if value.count(":") == 1 and "." in value:
        host, _, port = value.rpartition(":")
        if port.isdigit():
            return host
    return value


def _valid_ip(value: str) -> Optional[str]:
    value = _clean_ip_candidate(value)
    if not value:
        return None
    try:
        return str(ipaddress.ip_address(value))
    except ValueError:
        return None


def _iter_forwarded_for(header_value: str) -> Iterable[str]:
    for part in header_value.split(","):
        candidate = _valid_ip(part)
        if candidate:
            yield candidate


def get_client_ip(request: Request) -> str:
    """Return the browser IP, preferring common reverse-proxy and Cloudflare headers."""
    single_ip_headers = (
        "cf-connecting-ip",
        "true-client-ip",
        "x-real-ip",
    )
    for name in single_ip_headers:
        candidate = _valid_ip(request.headers.get(name, ""))
        if candidate:
            return candidate

    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        candidates = list(_iter_forwarded_for(forwarded))
        if candidates:
            public = next((ip for ip in candidates if ipaddress.ip_address(ip).is_global), None)
            return public or candidates[0]

    forwarded_header = request.headers.get("forwarded", "")
    if forwarded_header:
        for part in forwarded_header.replace(";", ",").split(","):
            key, sep, value = part.strip().partition("=")
            if sep and key.lower() == "for":
                candidate = _valid_ip(value)
                if candidate:
                    return candidate

    return request.client.host if request.client else ""
