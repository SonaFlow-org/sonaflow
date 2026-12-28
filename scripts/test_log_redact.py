"""A credential in a URL never reaches the log: not in a message, not in its arguments, not in a traceback.

Run: .venv/Scripts/python.exe -B scripts/test_log_redact.py
"""
import contextlib
import io
import logging
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))

import log_redact

TOKEN = "12345:" + "k" * 24
URL = f"https://api.example.org/key{TOKEN}/status"


class RedactTests(unittest.TestCase):
    def setUp(self):
        self.out = io.StringIO()
        handler = logging.StreamHandler(self.out)
        root = logging.getLogger()
        root.addHandler(handler)
        self.addCleanup(root.removeHandler, handler)
        log_redact.install()
        self.log = logging.getLogger("some.library")

    def test_message_and_arguments(self):
        self.log.warning("GET " + URL)
        self.log.warning('HTTP Request: %s %s "%s"', "GET", URL, "200 OK")
        text = self.out.getvalue()
        self.assertNotIn(TOKEN, text)
        self.assertEqual(text.count("key***/status"), 2)

    def test_traceback(self):
        try:
            raise RuntimeError(URL)
        except RuntimeError:
            self.log.exception("failed")
        self.assertNotIn(TOKEN, self.out.getvalue())
        self.assertIn("RuntimeError", self.out.getvalue())

    def test_uvicorn_handlers_and_url_objects(self):
        out = io.StringIO()
        handler = logging.StreamHandler(out)
        logger = logging.getLogger("uvicorn.access")
        logger.addHandler(handler)
        self.addCleanup(logger.removeHandler, handler)
        log_redact.install()

        class Url:
            def __str__(self):
                return URL

        logger.warning('%s - "%s" %d', "client", Url(), 500)
        self.assertEqual(out.getvalue().strip(), 'client - "https://api.example.org/key***/status" 500')

    def test_a_malformed_call_does_not_raise(self):
        with contextlib.redirect_stderr(io.StringIO()):
            self.log.warning("%d tracks", "five")

    def test_other_lines_are_left_alone(self):
        self.log.warning("robot 12:30, %d tracks", 5)
        self.assertIn("robot 12:30, 5 tracks", self.out.getvalue())


if __name__ == "__main__":
    unittest.main()
