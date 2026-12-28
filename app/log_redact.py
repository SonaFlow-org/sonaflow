"""Keeps "<id>:<secret>" credentials out of the logs: some HTTP APIs carry them in the URL path."""
import logging
import re

_CREDENTIAL = re.compile(r"\d{5,}:[\w-]{20,}")
_plain = logging.Formatter()


def redact(text: str) -> str:
    return _CREDENTIAL.sub("***", text)


class RedactFilter(logging.Filter):
    """On a handler, not a logger: only there records of every library pass."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            message = record.getMessage()
        except Exception:
            return True  # a malformed log call: logging reports it itself
        if redact(message) != message:
            record.msg = redact(str(record.msg))
            if isinstance(record.args, tuple):  # kept apart: the access log formats them itself
                record.args = tuple(a if isinstance(a, (int, float)) else redact(str(a)) for a in record.args)
            if redact(record.getMessage()) != record.getMessage():
                record.msg, record.args = redact(message), None
        if record.exc_info and not record.exc_text:
            record.exc_text = _plain.formatException(record.exc_info)
        if record.exc_text:
            record.exc_text = redact(record.exc_text)
        return True


def install() -> None:
    # uvicorn has handlers of its own, its records never reach the root ones.
    names = (None, "uvicorn", "uvicorn.error", "uvicorn.access")
    for handler in {h for name in names for h in logging.getLogger(name).handlers}:
        if not any(isinstance(f, RedactFilter) for f in handler.filters):
            handler.addFilter(RedactFilter())
