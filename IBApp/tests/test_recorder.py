import csv
import json
import math
import tempfile
import threading
import unittest
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from option_recorder.core import (
    BatchCycle, CsvRecorder, Quote, RecordingSession, Selection, Settings,
    StrikeQuery, csv_path, load_settings, save_settings, selections_from_checks, subscription_pages,
)


SELECTION = Selection("AAPL", "2027-01-15", (200.0, 210.0))
KEY = SELECTION.contracts()[0]
NOW = datetime(2026, 11, 24, 23, 59, 59, tzinfo=timezone.utc)


class ConfigurationTests(unittest.TestCase):
    def test_checked_calls_puts_and_both_preserve_exact_contracts_through_disk(self):
        checked = {(200., "C"), (210., "P"), (220., "C"), (220., "P")}
        selections = selections_from_checks(StrikeQuery("AAPL", "2027-01-15", 200, 220), checked)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "settings.json"
            save_settings(Settings(selections=selections), path)
            actual = {(key.strike, key.right) for key in load_settings(path).contracts}
        self.assertEqual(checked, actual)

    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "settings.json"
            original = Settings(selections=[SELECTION])
            save_settings(original, path)
            self.assertEqual(original, load_settings(path))
            self.assertFalse(path.with_suffix(".json.tmp").exists())

    def test_invalid_configuration(self):
        cases = [
            Settings(interval_seconds=math.nan),
            Settings(interval_seconds=0.1),
            Settings(port=70000),
            Settings(selections=[SELECTION, SELECTION]),
            Settings(selections=[replace(SELECTION, strikes=(math.inf,))]),
            Settings(selections=[replace(SELECTION, strikes=(200, 200))]),
            Settings(selections=[replace(SELECTION, expiration="2027-02-30")]),
            Settings(selections=[replace(SELECTION, symbol="../AAPL")]),
            Settings(selections=[replace(SELECTION, rights=())]),
            Settings(selections=[replace(SELECTION, multiplier="0")]),
            Settings(batch_size=200), Settings(batch_size=0), Settings(batch_size=1.5),
            Settings(batch_collect_seconds=0), Settings(batch_pause_seconds=0),
            Settings(request_spacing_seconds=.001), Settings(request_spacing_seconds=math.nan),
            Settings(batch_setup_timeout_seconds=math.inf),
        ]
        for settings in cases:
            with self.subTest(settings=settings), self.assertRaises(ValueError):
                settings.validate()

    def test_invalid_save_preserves_previous_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "settings.json"
            original = Settings(selections=[SELECTION])
            save_settings(original, path)
            with self.assertRaises(ValueError):
                save_settings(replace(original, port=0), path)
            self.assertEqual(original, load_settings(path))

    def test_multiple_stocks_dates_and_sides(self):
        settings = Settings(selections=[
            SELECTION, replace(SELECTION, expiration="2027-02-19"),
            Selection("MSFT", "2027-01-15", (400,), ("P",)),
        ])
        settings.validate()
        self.assertEqual(9, len(settings.contracts))

    def test_large_watchlist_is_saved_and_pages_preserve_exact_checked_contracts(self):
        selections = [
            replace(SELECTION, strikes=tuple(range(1, 251))),
            Selection("MSFT", "2027-01-15", (400,), ("P",)),
            replace(SELECTION, strikes=(300,), rights=("C",)),
            replace(SELECTION, expiration="2027-02-19", strikes=(200,)),
        ]
        settings = Settings(selections=selections, batch_size=199)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "settings.json"
            save_settings(settings, path)
            self.assertEqual(settings, load_settings(path))
        pages = subscription_pages(selections, settings.batch_size)
        keys = [[key for selection in page for key in selection.contracts()] for page in pages]
        self.assertEqual([199, 1, 2, 199, 103], [len(page) for page in keys])
        self.assertEqual(
            [("AAPL", "2027-01-15"), ("MSFT", "2027-01-15"), ("AAPL", "2027-02-19")],
            [(page[0].symbol, page[0].expiration) for page in keys[:3]],
        )
        flattened = [key for page in keys for key in page]
        self.assertCountEqual(settings.contracts, flattened)
        self.assertEqual(len(flattened), len(set(flattened)))
        for page in keys:
            self.assertEqual(1, len({(key.symbol, key.expiration, key.exchange) for key in page}))

    def test_legacy_settings_load_with_batch_defaults(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "settings.json"
            path.write_text(json.dumps({"interval_seconds": 3, "selections": []}), encoding="utf-8")
            settings = load_settings(path)
        self.assertEqual(3, settings.interval_seconds)
        self.assertEqual(180, settings.batch_size)


class CsvTests(unittest.TestCase):
    def test_two_hour_rotation_midnight_and_restart(self):
        with tempfile.TemporaryDirectory() as directory:
            recorder = CsvRecorder(Path(directory))
            quote = Quote(KEY, bid=1, ask=3)
            recorder.write([quote], NOW, True)
            CsvRecorder(Path(directory)).write([quote], NOW, True)
            next_day = datetime(2026, 11, 25, 0, 0, tzinfo=timezone.utc)
            recorder.write([quote], next_day, True)
            paths = sorted(Path(directory).glob("*.csv"))
            self.assertEqual(2, len(paths))
            self.assertIn("20261124T220000Z_20261125T000000Z", paths[0].name)
            self.assertIn("20261125T000000Z_20261125T020000Z", paths[1].name)
            with paths[0].open(newline="", encoding="utf-8") as handle:
                rows = list(csv.DictReader(handle))
            self.assertEqual(2, len(rows))
            self.assertEqual("2.0", rows[0]["mid"])
            self.assertEqual("", rows[0]["delta"])

    def test_exact_even_hour_boundary(self):
        before = NOW.replace(hour=13)
        after = NOW.replace(hour=14, minute=0, second=0)
        self.assertIn("T120000Z_", csv_path(Path("."), KEY, before).name)
        self.assertIn("T140000Z_", csv_path(Path("."), KEY, after).name)

    def test_grouping_separates_stock_expiration_and_side(self):
        with tempfile.TemporaryDirectory() as directory:
            recorder = CsvRecorder(Path(directory))
            keys = SELECTION.contracts() + [
                replace(KEY, symbol="MSFT"), replace(KEY, expiration="2027-02-19"),
            ]
            recorder.write([Quote(key) for key in keys], NOW, True)
            self.assertEqual(4, len(list(Path(directory).glob("*.csv"))))
            path = csv_path(Path(directory), KEY, NOW)
            with path.open(newline="", encoding="utf-8") as handle:
                self.assertEqual(2, len(list(csv.DictReader(handle))))

    def test_missing_and_disconnected_data_are_explicit(self):
        quote = Quote(KEY)
        self.assertEqual("WAITING_FOR_PRICES", quote.row(NOW, True)["status"])
        quote.bid, quote.ask = 5, 3
        self.assertIsNone(quote.row(NOW, True)["mid"])
        self.assertEqual("PARTIAL", quote.row(NOW, True)["status"])
        quote.error = "No subscription"
        self.assertEqual("ERROR", quote.row(NOW, True)["status"])
        self.assertEqual("DISCONNECTED", quote.row(NOW, False)["status"])

    def test_complete_row_retains_timestamps(self):
        quote = Quote(KEY, bid=1, ask=2, implied_volatility=.2, delta=.5,
                      gamma=.01, vega=.1, theta=-.02, greeks_at="old timestamp")
        row = quote.row(NOW, True)
        self.assertEqual("OK", row["status"])
        self.assertEqual("old timestamp", row["greeks_at"])
        self.assertNotEqual(row["sampled_at_utc"], row["greeks_at"])


class FakeProvider:
    def __init__(self, fail=False):
        self.closed = False
        self.fail = fail
        self.quotes = []
        self.ready = True
        self.ready_after_activation = True

    def start(self, settings, stop):
        if self.fail:
            raise ConnectionError("Broker unavailable")
        self.update_selections(settings.selections)

    def update_selections(self, selections):
        self.quotes = [Quote(key, bid=10, ask=12, delta=.5)
                       for selection in selections for key in selection.contracts()]
        self.ready = not self.quotes or self.ready_after_activation

    def reconciled(self):
        return self.ready

    def snapshot(self):
        return self.quotes, True

    def close(self):
        self.closed = True


class SessionTests(unittest.TestCase):
    def test_live_updates_validate_before_queueing_and_reject_updates_after_stop(self):
        session = RecordingSession(
            Settings(selections=[SELECTION]), FakeProvider(), lambda *args: None
        )
        with self.assertRaises(ValueError):
            session.update_selections([SELECTION, SELECTION])
        self.assertTrue(session.updates.empty())
        session.update_selections([])
        self.assertEqual([], session.updates.get_nowait())
        session.stop()
        with self.assertRaises(ValueError):
            session.update_selections([SELECTION])

    def test_records_and_stops_cleanly(self):
        with tempfile.TemporaryDirectory() as directory:
            sampled = threading.Event()
            provider = FakeProvider()
            events = []

            def emit(kind, payload):
                events.append((kind, payload))
                if kind == "sample":
                    sampled.set()

            session = RecordingSession(
                Settings(output_directory=directory, selections=[SELECTION], batch_collect_seconds=1),
                provider, emit,
            )
            session.start()
            self.assertTrue(sampled.wait(3))
            session.stop()
            session.thread.join(3)
            self.assertFalse(session.thread.is_alive())
            self.assertTrue(provider.closed)
            self.assertEqual("stopped", events[-1][0])
            self.assertEqual(2, len(list(Path(directory).glob("*.csv"))))

    def test_failure_is_reported_and_provider_is_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            events = []
            provider = FakeProvider(fail=True)
            session = RecordingSession(
                Settings(output_directory=directory, selections=[SELECTION]),
                provider, lambda *event: events.append(event),
            )
            session.start()
            session.thread.join(3)
            self.assertEqual("fatal", events[0][0])
            self.assertIn("Broker unavailable", events[0][1])
            self.assertTrue(provider.closed)

    def test_empty_watchlist_cannot_start(self):
        session = RecordingSession(Settings(), FakeProvider(), lambda *args: None)
        with self.assertRaises(ValueError):
            session.start()


class BatchCycleTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.provider = FakeProvider()
        self.events = []
        self.settings = Settings(
            selections=[SELECTION, Selection("MSFT", "2027-02-19", (400,), ("P",))],
            batch_size=2, interval_seconds=1, batch_collect_seconds=3,
            batch_pause_seconds=1, batch_setup_timeout_seconds=2,
        )
        self.cycle = BatchCycle(self.settings, self.provider, CsvRecorder(self.directory),
                                lambda *event: self.events.append(event))

    def samples(self):
        return [payload for kind, payload in self.events if kind == "sample"]

    def test_complete_rotation_is_fair_bounded_and_only_records_the_active_page(self):
        now = 0
        observed = []
        for index, (symbol, strike) in enumerate((("AAPL", 200), ("MSFT", 400), ("AAPL", 210))):
            self.cycle.step(now)
            self.assertEqual("collecting", self.cycle.phase)
            self.assertLessEqual(len(self.provider.quotes), 2)
            self.assertEqual({symbol}, {quote.key.symbol for quote in self.provider.quotes})
            self.assertEqual({strike}, {quote.key.strike for quote in self.provider.quotes})
            self.cycle.step(now + 3)
            self.assertEqual("draining", self.cycle.phase)
            self.assertFalse(self.provider.quotes)
            observed.extend(self.samples()[-1])
            self.cycle.step(now + 3)
            self.cycle.step(now + 3.99)
            self.assertEqual("pausing", self.cycle.phase)
            self.assertEqual(index + 1, len(self.samples()))
            now += 4
        self.assertCountEqual(
            [(key.symbol, key.expiration, key.strike, key.right) for key in self.settings.contracts],
            [(row["symbol"], row["expiration"], row["strike"], row["right"]) for row in observed],
        )
        self.cycle.step(now)
        self.assertEqual(0, self.cycle.current)
        self.assertEqual("AAPL", self.provider.quotes[0].key.symbol)

    def test_pause_starts_only_after_all_cancellations_finish(self):
        self.cycle.step(0)
        self.cycle.step(3)
        self.provider.ready = False
        self.cycle.step(100)
        self.assertEqual("draining", self.cycle.phase)
        self.provider.ready = True
        self.cycle.step(101)
        self.cycle.step(101.99)
        self.assertEqual("pausing", self.cycle.phase)
        self.cycle.step(102)
        self.assertEqual("MSFT", self.provider.quotes[0].key.symbol)

    def test_collection_shorter_than_sample_interval_still_saves_before_unsubscribe(self):
        self.cycle.settings = replace(self.settings, interval_seconds=10)
        self.cycle.step(0)
        self.cycle.step(2.99)
        self.assertFalse(self.samples())
        self.cycle.step(3)
        self.assertEqual(1, len(self.samples()))
        self.assertEqual(2, len(self.samples()[0]))
        self.assertFalse(self.provider.quotes)
        self.cycle.finish()
        self.assertEqual(1, len(self.samples()))

    def test_setup_deadline_records_incomplete_rows_then_advances(self):
        self.provider.ready_after_activation = False
        self.cycle.step(0)
        self.assertEqual("subscribing", self.cycle.phase)
        for quote in self.provider.quotes:
            quote.bid = quote.ask = None
        self.cycle.step(1)
        self.assertFalse(self.samples())
        self.cycle.step(2)
        self.assertEqual("collecting", self.cycle.phase)
        self.assertTrue(any("setup timeout" in str(payload) for kind, payload in self.events if kind == "log"))
        self.cycle.step(3)
        self.cycle.step(5)
        self.assertEqual(2, len(self.samples()))
        self.assertTrue(all(row["status"] == "WAITING_FOR_PRICES" for row in self.samples()[-1]))
        self.assertEqual("draining", self.cycle.phase)

    def test_worker_failure_during_collection_surfaces_before_window_ends(self):
        self.cycle.step(0)
        with patch.object(self.provider, "reconciled", side_effect=RuntimeError("Worker failed")):
            with self.assertRaisesRegex(RuntimeError, "Worker failed"):
                self.cycle.step(.1)

    def test_live_update_excludes_removed_sides_and_restart_uses_only_latest_selection(self):
        self.cycle.step(0)
        retained = replace(SELECTION, strikes=(200,), rights=("C",))
        self.cycle.update([retained])
        self.assertEqual([(200., "C")],
                         [(row["strike"], row["right"]) for row in self.samples()[-1]])
        self.cycle.step(1)
        self.assertEqual("pausing", self.cycle.phase)
        newest = replace(SELECTION, expiration="2027-03-19", strikes=(230,), rights=("P",))
        self.cycle.update([newest])
        self.cycle.step(2)
        self.cycle.step(3)
        self.assertEqual([newest.contracts()[0]], [quote.key for quote in self.provider.quotes])
        self.cycle.finish()
        self.assertEqual("2027-03-19", self.samples()[-1][0]["expiration"])

    def test_update_during_setup_and_empty_idle_can_resume_without_restarting(self):
        self.provider.ready_after_activation = False
        self.cycle.step(0)
        self.cycle.update([])
        self.cycle.step(1)
        self.cycle.step(2)
        self.assertEqual("idle", self.cycle.phase)
        self.assertFalse(self.samples())
        self.provider.ready_after_activation = True
        self.cycle.update([SELECTION])
        self.cycle.step(3)
        self.cycle.step(4)
        self.assertEqual("collecting", self.cycle.phase)
        self.cycle.finish()
        self.assertEqual(2, len(self.samples()[-1]))


if __name__ == "__main__":
    unittest.main()
