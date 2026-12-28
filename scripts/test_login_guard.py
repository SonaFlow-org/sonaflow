"""Password guessing is slowed down per address and per account, and a right password costs nothing.

Run: .venv/Scripts/python.exe -B scripts/test_login_guard.py
"""
from pathlib import Path
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))

import login_guard as guard


class GuardTests(unittest.TestCase):
    def setUp(self):
        guard._tries.clear()
        self.now = 1000.0
        patch = mock.patch.object(guard.time, "monotonic", lambda: self.now)
        patch.start()
        self.addCleanup(patch.stop)

    def test_the_sixteenth_wrong_password_waits_a_minute(self):
        self.assertEqual([guard.begin("1.1.1.1", "admin") for _ in range(15)], [0] * 15)
        self.assertGreater(guard.begin("1.1.1.1", "admin"), 0)
        self.assertEqual(guard.begin("2.2.2.2", "anna"), 0)
        self.now += 61
        self.assertEqual(guard.begin("1.1.1.1", "admin"), 0)

    def test_changing_the_address_does_not_help(self):
        got = [guard.begin(f"10.0.0.{i}", "admin") for i in range(40)]
        self.assertEqual(got.count(0), 30)
        self.assertEqual(guard.begin("10.0.1.1", "anna"), 0)
        self.now += 601
        self.assertEqual(guard.begin("10.0.1.2", "admin"), 0)

    def test_right_passwords_never_wait(self):
        for _ in range(100):
            self.assertEqual(guard.begin("1.1.1.1", "admin"), 0)
            guard.passed("1.1.1.1", "admin")
        self.assertEqual(guard._tries, {})

    def test_a_right_password_does_not_clear_wrong_ones(self):
        for _ in range(14):
            guard.begin("1.1.1.1", "admin")
        guard.begin("1.1.1.1", "own")
        guard.passed("1.1.1.1", "own")
        self.assertEqual(guard.begin("1.1.1.1", "admin"), 0)
        self.assertGreater(guard.begin("1.1.1.1", "admin"), 0)

    def test_memory_is_bounded(self):
        with mock.patch.object(guard, "_MAX_KEYS", 50):
            for i in range(500):
                guard.begin(f"ip{i}", f"user{i}")
            self.assertLessEqual(len(guard._tries), 52)


if __name__ == "__main__":
    unittest.main(verbosity=2)
