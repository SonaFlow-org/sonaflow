"""Several tabs of one browser share a session: commands go to the one that plays.

Run: .venv/Scripts/python.exe -B scripts/test_device_bus.py
"""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app"))

from device_bus import DeviceBus, DeviceInfo


def drain(q):
    out = []
    while not q.empty():
        out.append(q.get_nowait()["type"])
    return out


class BusTests(unittest.TestCase):
    def setUp(self):
        self.bus = DeviceBus()

    def join(self, token, tab, user=1):
        return self.bus.register(user, token, DeviceInfo(token=token), tab)

    def test_a_second_tab_does_not_push_the_first_out(self):
        a, b = self.join("t", "a"), self.join("t", "b")
        self.bus.route_to_token(1, "t", {"type": "command"})
        self.assertEqual((drain(a), drain(b)), (["command"], []))

    def test_the_tab_that_plays_takes_the_commands(self):
        a, b = self.join("t", "a"), self.join("t", "b")
        self.assertTrue(self.bus.set_active(1, "t", b))
        self.assertFalse(self.bus.set_active(1, "t", b))
        self.bus.route_to_token(1, "t", {"type": "command"})
        self.assertEqual((drain(a), drain(b)), (["target_moved"], ["command"]))

    def test_the_same_page_reconnecting_replaces_its_connection(self):
        a = self.join("t", "a")
        self.bus.set_active(1, "t", a)
        again = self.join("t", "a")
        self.assertEqual(drain(a), ["_kick"])
        self.assertFalse(self.bus.unregister(1, "t", queue=a))
        self.assertTrue(self.bus.is_active(1, "t", again))

    def test_offline_only_with_the_last_tab(self):
        a, b = self.join("t", "a"), self.join("t", "b")
        self.assertFalse(self.bus.unregister(1, "t", queue=a))
        self.assertTrue(self.bus.is_online(1, "t"))
        self.assertTrue(self.bus.unregister(1, "t", queue=b))
        self.assertFalse(self.bus.is_online(1, "t"))

    def test_a_deleted_session_closes_every_tab(self):
        a, b, other = self.join("t", "a"), self.join("t", "b"), self.join("o", "a")
        self.bus.kick("t")
        self.assertEqual((drain(a), drain(b), drain(other)), (["_kick"], ["_kick"], []))
        self.bus.kick_user(1, exclude_token="t")
        self.assertEqual((drain(a), drain(other)), ([], ["_kick"]))


if __name__ == "__main__":
    unittest.main()
