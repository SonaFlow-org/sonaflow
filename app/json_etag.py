"""ETag / 304 for JSON GET responses.

The client re-reads the same JSON on every start (labels, storage, settings).
With an ETag and "no-cache" the browser revalidates each time and an unchanged
body comes back as an empty 304. Freshness is unchanged: every request still
asks the server. Sits inside gzip, so the hash covers the uncompressed body.
"""
import hashlib

from starlette.datastructures import Headers, MutableHeaders

_MAX_BUFFER = 8 * 1024 * 1024
_EXCLUDED_PREFIXES = ("/api/library/stream",)


def _eligible(path: str) -> bool:
    if path != "/auth/me" and not path.startswith("/api/"):
        return False
    return not path.startswith(_EXCLUDED_PREFIXES)


def etag_of(body: bytes) -> str:
    return f'"{hashlib.blake2b(body, digest_size=16).hexdigest()}"'


def matches(if_none_match: str, etag: str) -> bool:
    if not if_none_match:
        return False
    if if_none_match.strip() == "*":
        return True
    tags = (t.strip() for t in if_none_match.split(","))
    return any(t.removeprefix("W/") == etag for t in tags)


class JsonETagMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] != "GET" or not _eligible(scope["path"]):
            await self.app(scope, receive, send)
            return
        if_none_match = Headers(scope=scope).get("if-none-match", "")
        start = None
        chunks: list[bytes] = []
        size = 0
        passthrough = False

        async def wrapped(message):
            nonlocal start, size, passthrough
            if passthrough:
                await send(message)
                return
            if message["type"] == "http.response.start":
                headers = Headers(raw=message["headers"])
                if (message["status"] != 200
                        or "application/json" not in headers.get("content-type", "")
                        or "etag" in headers
                        or "content-encoding" in headers
                        or "no-store" in headers.get("cache-control", "")):
                    passthrough = True
                    await send(message)
                    return
                start = message
                return
            if message["type"] != "http.response.body":
                await send(message)
                return
            body = message.get("body", b"")
            chunks.append(body)
            size += len(body)
            if message.get("more_body", False):
                if size > _MAX_BUFFER:
                    passthrough = True
                    await send(start)
                    await send({"type": "http.response.body", "body": b"".join(chunks), "more_body": True})
                return
            full = b"".join(chunks)
            etag = etag_of(full)
            headers = MutableHeaders(raw=list(start["headers"]))
            headers["etag"] = etag
            if "cache-control" not in headers:
                headers["cache-control"] = "no-cache, private"
            if matches(if_none_match, etag):
                for name in ("content-length", "content-type"):
                    if name in headers:
                        del headers[name]
                await send({"type": "http.response.start", "status": 304, "headers": headers.raw})
                await send({"type": "http.response.body", "body": b""})
                return
            await send({**start, "headers": headers.raw})
            await send({"type": "http.response.body", "body": full})

        await self.app(scope, receive, wrapped)
