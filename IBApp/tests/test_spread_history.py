import json
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from option_recorder.spread_history import SpreadHistory
from test_trading import ticket


class SpreadHistoryTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.path = Path(directory) / "spreads.json"
        self.history = SpreadHistory(self.path)

    def test_roundtrip_preserves_complete_combination_without_account_limit_or_order_ids(self):
        original = ticket()
        self.assertEqual((), self.history.load())
        self.history.record(original)
        restored, = SpreadHistory(self.path).load()
        self.assertEqual(original.legs, restored.legs)
        self.assertEqual((3, "CBOE", "DAY"), (restored.quantity, restored.route, restored.tif))
        data = json.loads(self.path.read_text())
        self.assertNotIn("U1234567", self.path.read_text())
        self.assertEqual({"legs", "quantity", "route", "tif", "last_used_at"}, set(data["spreads"][0]))

    def test_repeated_combination_updates_defaults_without_duplicate_and_reverse_is_distinct(self):
        original = ticket()
        self.history.record(original)
        updated = replace(original, legs=tuple(replace(leg, key=replace(leg.key, exchange="ISE"))
                                               for leg in reversed(original.legs)), route="ISE", quantity=5)
        self.history.record(updated)
        restored, = self.history.load()
        self.assertEqual(5, restored.quantity)
        self.assertEqual(updated.legs, restored.legs)
        opposite = replace(updated, legs=tuple(replace(leg, action="SELL" if leg.action == "BUY" else "BUY")
                                               for leg in updated.legs))
        self.history.record(opposite)
        self.assertEqual(2, len(self.history.load()))
        self.assertEqual(opposite.legs, self.history.load()[0].legs)

    def test_malformed_history_is_reported_and_never_overwritten(self):
        for content in ('{"version":', '{"version": 9, "spreads": []}',
                        '{"version": 1, "spreads": [{"legs": []}]}'):
            with self.subTest(content=content):
                self.path.write_text(content)
                with self.assertRaises(ValueError):
                    self.history.load()
                with self.assertRaises(ValueError):
                    self.history.record(ticket())
                with self.assertRaises(ValueError):
                    self.history.delete(())
                self.assertEqual(content, self.path.read_text())

    def test_delete_persists_selected_identities_without_dropping_newer_unselected_entries(self):
        original = ticket()
        self.history.record(original)
        selected = self.history.load()
        other = replace(original, legs=tuple(replace(leg, action="SELL" if leg.action == "BUY" else "BUY")
                                             for leg in original.legs))
        self.history.record(other)
        retained = self.history.delete(selected)
        self.assertEqual((other.legs,), tuple(record.legs for record in retained))
        self.assertEqual(retained, SpreadHistory(self.path).load())
        self.assertEqual((), self.history.delete(retained))
        self.assertEqual((), SpreadHistory(self.path).load())

    def test_atomic_write_failure_preserves_previous_history_and_cleans_temporary_file(self):
        self.history.record(ticket())
        before = self.path.read_bytes()
        for operation in (lambda: self.history.record(replace(ticket(), quantity=7)),
                          lambda: self.history.delete(self.history.load())):
            with self.subTest(operation=operation):
                with patch("option_recorder.spread_history.os.replace", side_effect=OSError("disk unavailable")):
                    with self.assertRaisesRegex(OSError, "disk unavailable"):
                        operation()
                self.assertEqual(before, self.path.read_bytes())
                self.assertEqual([self.path], list(self.path.parent.iterdir()))


if __name__ == "__main__":
    unittest.main()
