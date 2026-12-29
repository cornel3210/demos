import csv
import tempfile
import threading
import time
import tkinter as tk
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from option_recorder.broker import IBProvider
from option_recorder.core import Quote, Selection, Settings, load_settings, save_settings, utc_now
from option_recorder.ui import Application


class FakeBroker:
    instances = []

    def __init__(self, emit):
        self.quotes = []
        self.start_count = 0
        self.open_count = 0
        self.close_count = 0
        self.instances.append(self)

    def open(self, settings, cancel):
        self.open_count += 1

    def discover_options(self, query, cancel):
        return [
            replace(query.template.contracts()[0], strike=strike, right=right)
            for strike in (200., 210., 220.)
            if query.minimum <= strike <= query.maximum for right in ("C", "P")
        ]

    def start(self, settings, stop):
        self.start_count += 1
        self.update_selections(settings.selections)

    def update_selections(self, selections):
        existing = {quote.key: quote for quote in self.quotes}
        self.quotes = [
            existing.get(key) or Quote(
                key, bid=10, ask=12, implied_volatility=.25, delta=.5,
                gamma=.02, vega=.1, theta=-.05,
            )
            for selection in selections for key in selection.contracts()
        ]

    def snapshot(self):
        return self.quotes, True

    def reconciled(self):
        return True

    def close(self):
        self.close_count += 1


class DesktopTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.settings_file = self.directory / "settings.json"
        self.root = tk.Tk()
        self.root.withdraw()
        FakeBroker.instances = []
        self.broker = patch("option_recorder.broker.IBProvider", FakeBroker)
        self.broker.start()
        self.addCleanup(self.broker.stop)
        self.save = patch("option_recorder.ui.save_settings", side_effect=lambda settings: save_settings(
            settings, self.settings_file
        ))
        self.save_mock = self.save.start()
        self.addCleanup(self.save.stop)
        errors = patch("option_recorder.ui.messagebox.showerror")
        self.error = errors.start()
        self.addCleanup(errors.stop)
        with patch("option_recorder.ui.load_settings", return_value=Settings(
            output_directory=str(self.directory / "data"), batch_collect_seconds=1,
            batch_pause_seconds=.1,
        )):
            self.app = Application(self.root)

    def tearDown(self):
        self.app.discovery_stop.set()
        if self.app.discovery_thread:
            self.app.discovery_thread.join(3)
        if self.app.session:
            self.app.session.stop()
            self.app.session.thread.join(3)
        for callback in self.root.tk.splitlist(self.root.tk.call("after", "info")):
            self.root.after_cancel(callback)
        self.root.destroy()

    def pump_until(self, predicate):
        deadline = time.monotonic() + 4
        while not predicate() and time.monotonic() < deadline:
            self.root.update()
            time.sleep(.02)
        self.assertTrue(predicate(), self.app.status.get())

    def load(self, symbol="AAPL", expiration="2027-01-15", minimum=200, maximum=210):
        self.app.symbol.set(symbol)
        self.app.expiration.set(expiration)
        self.app.minimum.set(str(minimum))
        self.app.maximum.set(str(maximum))
        self.app._load_strikes()
        self.pump_until(lambda: not self.app.loading)

    def checked(self):
        return {pair for pair, variable in self.app.choices.items() if variable.get()}

    def choose(self, checked):
        for pair, variable in self.app.choices.items():
            variable.set(pair in checked)
            self.app._checked(pair, variable)

    def save_stock(self):
        self.app._save_selection()
        self.error.assert_not_called()

    def edit(self):
        self.app.selection_tree.selection_set("0")
        self.app._edit()
        self.pump_until(lambda: not self.app.loading)

    def test_new_range_defaults_to_both_and_saves_without_second_step(self):
        self.load()
        self.assertEqual({(200., "C"), (200., "P"), (210., "C"), (210., "P")}, self.checked())
        self.save_stock()
        stored = load_settings(self.settings_file)
        self.assertEqual(4, len(stored.contracts))
        self.assertEqual(1, len(self.app.groups))
        self.assertEqual(1, FakeBroker.instances[0].open_count)
        self.assertEqual(1, FakeBroker.instances[0].close_count)

    def test_batch_controls_persist_and_invalid_budget_cannot_overwrite_them(self):
        self.app.batch_size.set("199")
        self.app.batch_collect.set("15")
        self.app.batch_pause.set("3")
        self.app.request_spacing.set("0.1")
        self.app.batch_setup_timeout.set("45")
        self.assertTrue(self.app._save())
        stored = load_settings(self.settings_file)
        self.assertEqual((199, 15, 3, .1, 45), (
            stored.batch_size, stored.batch_collect_seconds, stored.batch_pause_seconds,
            stored.request_spacing_seconds, stored.batch_setup_timeout_seconds,
        ))
        self.app.batch_size.set("200")
        self.assertFalse(self.app._save())
        self.assertEqual(stored, load_settings(self.settings_file))
        self.assertIn("1 to 199", self.error.call_args.args[1])

    def test_new_page_clears_previous_quotes_and_displays_rotation_progress(self):
        key = Selection("AAPL", "2027-01-15", (200.,), ("C",)).contracts()[0]
        self.app._show_quotes([Quote(key, bid=10).row(utc_now(), True)])
        self.app.emit("batch", {
            "phase": "subscribing", "page": 2, "total": 5, "symbol": "MSFT",
            "expiration": "2027-02-19", "contracts": 180,
        })
        self.pump_until(lambda: "subscribing" in self.app.batch_status.get())
        self.assertFalse(self.app.quote_tree.get_children())
        self.assertIn("2/5", self.app.batch_status.get())
        self.assertIn("MSFT 2027-02-19", self.app.batch_status.get())
        self.assertIn("180 contracts", self.app.batch_status.get())
        self.assertIn("MSFT | expiration 2027-02-19", self.app.current_request.get())
        self.assertIn("subscribing", self.app.current_request.get())
        self.app.emit("batch", {"phase": "idle"})
        self.pump_until(lambda: "no contracts selected" in self.app.batch_status.get())
        self.assertEqual("Current request: none (recording idle).", self.app.current_request.get())

    def test_current_request_tracks_stock_expiration_and_clears_between_batches_and_on_stop(self):
        batch = {"phase": "subscribing", "page": 1, "total": 3, "contracts": 2}
        for symbol, expiration in (("AAPL", "2027-01-15"), ("AAPL", "2027-02-19"),
                                   ("MSFT", "2027-03-19")):
            batch.update(symbol=symbol, expiration=expiration)
            self.app.emit("batch", dict(batch))
            self.pump_until(lambda: f"{symbol} | expiration {expiration}" in self.app.current_request.get())
            batch["page"] += 1
        batch.update(phase="collecting", page=3)
        self.app.emit("batch", dict(batch))
        self.pump_until(lambda: "collecting" in self.app.current_request.get())
        key = Selection("MSFT", "2027-03-19", (200.,), ("C",)).contracts()[0]
        self.app.emit("sample", [Quote(key, bid=10).row(utc_now(), True)])
        self.pump_until(lambda: bool(self.app.quote_tree.get_children()))
        self.assertIn("MSFT | expiration 2027-03-19", self.app.current_request.get())
        batch["phase"] = "draining"
        self.app.emit("batch", dict(batch))
        self.pump_until(lambda: "unsubscribing" in self.app.current_request.get())
        self.assertIn("Current request: none", self.app.current_request.get())
        batch["phase"] = "pausing"
        self.app.emit("batch", dict(batch))
        self.pump_until(lambda: "pausing" in self.app.current_request.get())
        self.assertNotIn("MSFT", self.app.current_request.get())
        self.app.emit("stopped", None)
        self.pump_until(lambda: "recording stopped" in self.app.current_request.get())

    def test_current_request_is_visible_on_every_tab_at_minimum_window_size(self):
        self.root.geometry("1000x750")
        self.root.deiconify()
        for tab in self.app.notebook.tabs():
            self.app.notebook.select(tab)
            self.root.update()
            label = self.app.current_request_label
            self.assertTrue(label.winfo_ismapped())
            self.assertGreaterEqual(label.winfo_rootx(), self.root.winfo_rootx())
            self.assertLessEqual(label.winfo_rootx() + label.winfo_width(),
                                 self.root.winfo_rootx() + self.root.winfo_width())
            self.assertLessEqual(label.winfo_rooty() + label.winfo_height(),
                                 self.root.winfo_rooty() + self.root.winfo_height())

    def test_spread_builder_uses_retained_prices_from_different_recording_pages_without_submitting(self):
        near = Selection("AAPL", "2027-01-15", (200., 210.), ("C",))
        far = replace(near, expiration="2027-02-19", strikes=(200.,))
        self.app.selections = [near, far]
        self.app._refresh_selections()
        received = utc_now().isoformat()

        def row(key, bid, ask):
            return Quote(key, bid=bid, ask=ask, data_type="Frozen",
                         bid_at=received, ask_at=received).row(utc_now(), True)

        self.app.emit("sample", [row(near.contracts()[0], 10, 12), row(near.contracts()[1], 5, 7)])
        self.pump_until(lambda: len(self.app.price_book.prices) == 2)
        self.app.emit("sample", [row(far.contracts()[0], 13, 15)])
        self.pump_until(lambda: len(self.app.price_book.prices) == 3)
        self.assertEqual(1, len(self.app.quote_tree.get_children()))
        tab = self.app.trading
        tab._open_builder()
        builder = tab.builder
        builder.variables["strategy"].set("Calendar")
        builder.variables["strike"].set("200")
        self.assertIn("3.0000 DEBIT", builder.summary.get())
        self.assertIn("stopped/disconnected", builder.summary.get())
        builder._apply()
        self.assertEqual(tab.entry_tabs.tabs()[1], tab.entry_tabs.select())
        self.assertEqual("Desk.Treeview", builder.preview["style"])
        self.assertEqual([far.expiration, near.expiration], [leg.key.expiration for leg in tab.legs])
        self.assertEqual("3", tab.limit.get())
        self.assertEqual("DEBIT", tab.net.get())
        self.assertIsNone(tab.broker)
        self.assertFalse(FakeBroker.instances)
        tab._use_mid()
        self.assertEqual("3", tab.limit.get())
        self.assertEqual("DEBIT", tab.net.get())
        tab.account.set("U1234567")
        ticket = tab._ticket()
        self.assertEqual({"CBOE"}, {leg.key.exchange for leg in ticket.legs})
        self.app.selections = [near]
        self.app._refresh_selections()
        tab.refresh_prices()
        self.assertNotIn(far.contracts()[0], self.app.price_book.prices)
        self.assertIsNone(tab.current_estimate)
        self.assertEqual("disabled", str(tab.mid_button["state"]))
        self.error.assert_not_called()

    def test_order_cache_reads_latest_ticks_before_csv_sampling_and_survives_stop(self):
        selection = Selection("AAPL", "2027-01-15", (200.,), ("C",))
        self.app.selections = [selection]
        key = selection.contracts()[0]
        received = utc_now().isoformat()
        quote = Quote(key, bid=10, ask=12, bid_at=received, ask_at=received)
        provider = SimpleNamespace(snapshot=lambda: ([quote], True))
        session = SimpleNamespace(provider=provider, stop_event=threading.Event())
        with patch.object(self.app, "session", session):
            first = self.app._monitored_snapshot()
            self.assertEqual(10, first.price_for(key).bid)
            quote.bid = 11
            latest = self.app._monitored_snapshot()
            self.assertEqual(11, latest.price_for(key).bid)
            self.assertEqual(10, first.price_for(key).bid)
        stopped = self.app._monitored_snapshot()
        self.assertFalse(stopped.recording)
        self.assertEqual(11, stopped.price_for(key).bid)

    def test_after_hours_close_only_tick_is_visible_with_explanation(self):
        key = Selection("AAPL", "2027-01-15", (200.,), ("C",)).contracts()[0]
        provider = IBProvider(lambda *args: None)
        provider.quotes[1000] = Quote(key)
        provider.marketDataType(1000, 1)
        provider.tickPrice(1000, 9, 12.5, None)
        row = provider.quotes[1000].row(utc_now(), True)
        self.app._show_quotes([row])
        item = self.app.quote_tree.get_children()[0]
        self.assertEqual("PARTIAL", self.app.quote_tree.set(item, "status"))
        self.assertEqual("12.5", self.app.quote_tree.set(item, "close"))
        for field in ("bid", "ask", "last", "delta"):
            self.assertEqual("", self.app.quote_tree.set(item, field))
        details = self.app.quote_detail.get()
        self.assertIn("Only previous close received: 12.5", details)
        self.assertIn(row["close_at"], details)
        self.assertIn("No model IV or Greeks received", details)
        self.assertIn("Automatic mode requests Frozen", details)
        self.assertIn("historical recovery", details)

    def test_quote_details_follow_selection_and_are_preserved_across_samples(self):
        keys = Selection("AAPL", "2027-01-15", (200., 210.), ("C",)).contracts()
        first = Quote(keys[0])
        second = Quote(keys[1], close=0, model_price=1.5, underlying_price=200, delta=.5,
                       implied_volatility=.2, gamma=.01, vega=.1)
        self.app._show_quotes([first.row(utc_now(), True), second.row(utc_now(), True)])
        self.assertIn("No bid, ask, last trade or previous close", self.app.quote_detail.get())
        self.assertEqual("WAITING_FOR_PRICES", self.app.quote_tree.set(
            self.app.quote_tree.get_children()[0], "status"
        ))
        selected = self.app.quote_tree.get_children()[1]
        self.app.quote_tree.selection_set(selected)
        self.app._quote_selected()
        self.assertIn("Only previous close received: 0", self.app.quote_detail.get())
        self.assertIn("Missing model values: theta", self.app.quote_detail.get())
        self.assertEqual("0", self.app.quote_tree.set(selected, "close"))
        self.assertEqual("1.5", self.app.quote_tree.set(selected, "model_price"))
        self.assertEqual("200", self.app.quote_tree.set(selected, "underlying_price"))
        second.error = "IB 354: Not subscribed"
        self.app._show_quotes([first.row(utc_now(), True), second.row(utc_now(), True)])
        self.assertEqual((selected,), self.app.quote_tree.selection())
        self.assertIn("IB 354: Not subscribed", self.app.quote_detail.get())
        self.app._show_quotes([first.row(utc_now(), True)])
        self.assertIn("No bid, ask, last trade or previous close", self.app.quote_detail.get())
        self.app._show_quotes([])
        self.assertEqual("Select an option row to see which data has arrived.", self.app.quote_detail.get())

    def test_edit_restores_only_saved_choices_including_unchecked_gaps_and_new_strikes(self):
        self.load(maximum=220)
        selected = {(200., "C"), (220., "P")}
        self.choose(selected)
        self.save_stock()
        self.edit()
        self.assertEqual(selected, self.checked())
        self.assertFalse(self.app.choices[(210., "C")].get())
        self.assertFalse(self.app.choices[(210., "P")].get())
        self.app.maximum.set("230")
        self.app._load_strikes()
        self.pump_until(lambda: not self.app.loading)
        self.assertEqual(selected, self.checked())
        self.choose({(210., "C"), (210., "P"), (220., "C")})
        self.save_stock()
        self.edit()
        self.assertEqual({(210., "C"), (210., "P"), (220., "C")}, self.checked())
        self.assertEqual(1, len(self.app.groups))

    def test_bulk_calls_puts_both_and_empty_selection(self):
        self.load()
        self.app._select_types(("P",))
        self.assertEqual({(200., "P"), (210., "P")}, self.checked())
        self.app._select_types(("C",))
        self.assertEqual({(200., "C"), (210., "C")}, self.checked())
        self.app._select_types(("C", "P"))
        self.assertEqual(4, len(self.checked()))
        self.app._select_types(())
        self.app._save_selection()
        self.error.assert_called_once()
        self.assertFalse(self.settings_file.exists())

    def test_invalid_range_never_starts_lookup(self):
        for minimum, maximum in (("220", "200"), ("nan", "220"), ("200", "inf"), ("", "220")):
            with self.subTest(minimum=minimum, maximum=maximum):
                self.load(minimum=minimum, maximum=maximum)
                self.assertFalse(self.app.loading)
                self.assertFalse(FakeBroker.instances)
        self.assertEqual(4, self.error.call_count)

    def test_input_changes_invalidate_loaded_choices_before_save(self):
        self.load()
        self.app.expiration.set("2027-02-19")
        self.app._save_selection()
        self.error.assert_called_once()
        self.assertIsNone(self.app.loaded_query)
        self.assertFalse(self.settings_file.exists())

    def test_failed_or_empty_lookup_does_not_invent_strikes(self):
        with patch.object(FakeBroker, "discover_options", side_effect=ValueError("Unknown expiration")):
            self.load()
        self.error.assert_called_once()
        self.assertIsNone(self.app.loaded_query)
        self.assertFalse(self.app.choices)
        self.error.reset_mock()
        self.load(minimum=1, maximum=2)
        self.error.assert_not_called()
        self.assertIsNone(self.app.loaded_query)
        self.assertIn("No listed contracts", self.app.picker_status.get())

    def test_inputs_changed_during_async_lookup_discard_old_result(self):
        release = threading.Event()
        entered = threading.Event()
        original = FakeBroker.discover_options

        def delayed(provider, query, cancel):
            entered.set()
            release.wait(3)
            return original(provider, query, cancel)

        with patch.object(FakeBroker, "discover_options", delayed):
            try:
                self.app.symbol.set("AAPL")
                self.app.expiration.set("2027-01-15")
                self.app.minimum.set("200")
                self.app.maximum.set("210")
                self.app._load_strikes()
                self.assertTrue(entered.wait(1))
                self.app.symbol.set("MSFT")
            finally:
                release.set()
            self.pump_until(lambda: not self.app.loading)
        self.assertIsNone(self.app.loaded_query)
        self.assertFalse(self.app.choices)
        self.error.assert_not_called()

    def test_failed_save_preserves_previous_set_and_keeps_editor(self):
        self.load()
        self.save_stock()
        previous = load_settings(self.settings_file)
        self.edit()
        self.choose({(200., "C")})
        with patch("option_recorder.ui.save_settings", side_effect=OSError("Disk full")):
            self.app._save_selection()
        self.assertEqual(previous, load_settings(self.settings_file))
        self.assertEqual(previous.selections, self.app.selections)
        self.assertEqual({(200., "C")}, self.checked())
        self.assertIn("Disk full", self.error.call_args.args[1])

    def test_live_picker_save_update_and_remove_keep_recording(self):
        self.load()
        self.save_stock()
        self.app.interval.set("1")
        self.app._start()
        self.pump_until(lambda: len(self.app.quote_tree.get_children()) == 4)
        session = self.app.session
        provider = session.provider
        instances = len(FakeBroker.instances)
        self.edit()
        self.assertEqual(instances, len(FakeBroker.instances))
        self.app.maximum.set("220")
        self.app._load_strikes()
        self.pump_until(lambda: not self.app.loading)
        self.assertFalse(self.app.choices[(220., "C")].get())
        self.assertFalse(self.app.choices[(220., "P")].get())
        self.choose({(200., "C"), (220., "P")})
        self.save_stock()
        self.pump_until(lambda: not self.app.applying and len(self.app.quote_tree.get_children()) == 2)
        self.assertIs(session, self.app.session)
        self.assertEqual(1, provider.start_count)
        self.assertEqual(0, provider.close_count)
        self.edit()
        self.load(symbol="MSFT", expiration="2027-02-19", maximum=220)
        self.assertEqual(set(), self.checked())
        self.choose({(210., "C"), (210., "P")})
        self.save_stock()
        self.pump_until(lambda: any(
            "MSFT" in str(self.app.quote_tree.item(item, "values")[0])
            for item in self.app.quote_tree.get_children()
        ))
        self.assertIs(session, self.app.session)
        self.app.selection_tree.selection_set("0")
        self.app._remove()
        self.pump_until(lambda: not self.app.applying and not self.app.quote_tree.get_children())
        self.assertIs(session, self.app.session)
        self.assertEqual([], load_settings(self.settings_file).selections)
        self.load()
        self.save_stock()
        self.pump_until(lambda: len(self.app.quote_tree.get_children()) == 4)
        self.assertIs(session, self.app.session)
        self.app._stop()
        self.pump_until(lambda: self.app.session is None)
        self.assertEqual(1, provider.close_count)
        self.error.assert_not_called()
        paths = list((self.directory / "data").glob("*.csv"))
        self.assertEqual(4, len(paths))
        for path in paths:
            with path.open(newline="", encoding="utf-8") as handle:
                rows = list(csv.DictReader(handle))
            self.assertTrue(rows)
            self.assertTrue(all(row["status"] == "OK" for row in rows))

    def test_live_settings_changes_are_rejected_without_affecting_saved_data(self):
        self.load()
        self.save_stock()
        self.app._start()
        self.pump_until(lambda: bool(self.app.quote_tree.get_children()))
        previous = load_settings(self.settings_file)
        for field, value in ((self.app.port, "4002"), (self.app.batch_size, "179")):
            original = field.get()
            field.set(value)
            self.assertFalse(self.app._save())
            self.assertIn("Stop first", self.error.call_args.args[1])
            self.assertEqual(previous, load_settings(self.settings_file))
            field.set(original)


if __name__ == "__main__":
    unittest.main()
