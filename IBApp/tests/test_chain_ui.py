import gc
import threading
import tempfile
import time
import tkinter as tk
import unittest
from tkinter import ttk
from dataclasses import replace
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from option_recorder.chain import OptionChain
from option_recorder.broker import StockQuote
from option_recorder.core import Quote, Selection, Settings, timestamp, utc_now
from option_recorder.spreads import MonitoredSnapshot, spread_legs
from option_recorder.trading_ui import TradingTab
from option_recorder.spread_history import SpreadHistory
from option_recorder.ui import Application
from test_spreads import FAR, NEAR, snapshot


class ChainDesktopTests(unittest.TestCase):
    def setUp(self):
        self.root = tk.Tk()
        self.root.withdraw()
        self.source = MonitoredSnapshot()
        self.quotes = []
        self.tab = TradingTab(self.root, lambda: Settings(), lambda: self.source)
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.tab.history = SpreadHistory(Path(directory) / "spreads.json")
        self.tab.pack(fill="both", expand=True)
        self.tab.broker = Mock(clientId=20)
        self.error = self.enterContext(patch("option_recorder.chain_ui.messagebox.showerror"))
        self.confirm = self.enterContext(patch("option_recorder.trading_ui.messagebox.askyesno"))
        self.panel = self.tab.chain_panel
        self.chain = OptionChain("MSFT", "USD", "MSFT", "100",
                                 (NEAR.expiration, FAR.expiration), (100., 110., 120.))

    def tearDown(self):
        if not self.tab.closing:
            self.tab.close()
        deadline = time.monotonic() + 2
        while not self.tab.closed and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertTrue(self.tab.closed)
        for callback in self.root.tk.splitlist(self.root.tk.call("after", "info")):
            self.root.after_cancel(callback)
        self.root.destroy()
        self.tab = None
        gc.collect()

    def fake_session(self):
        stop = threading.Event()
        session = SimpleNamespace(
            thread=Mock(), stop_event=stop, settings=replace(Settings(), client_id=21),
            provider=Mock(), load=Mock(), watch=Mock(), track=Mock(), start=Mock(), stop=Mock(side_effect=stop.set),
        )
        session.thread.is_alive.return_value = True
        session.provider.snapshot.side_effect = lambda: (self.quotes, True)
        session.snapshot = lambda: session.provider.snapshot()
        return session

    def choose_chain(self):
        self.panel.session = self.fake_session()
        self.panel.chains = {self.chain.label: self.chain}
        self.panel.series.set(self.chain.label)
        self.panel._choose_series()

    def choose_strikes(self, indices=(0, 1)):
        self.panel.strikes.selection_clear(0, "end")
        for index in indices:
            self.panel.strikes.selection_set(index)
        self.panel._watch_selected()
        now = timestamp(utc_now())
        self.quotes = [
            Quote(key, bid=10 if key.strike == 100 else 5, ask=12 if key.strike == 100 else 7,
                  bid_at=now, ask_at=now, data_type="Frozen")
            for key in self.panel.active.contracts()
        ]
        self.panel.refresh_quotes()
        self.tab.refresh_prices()

    def choose_template(self, **values):
        for name, value in values.items():
            self.tab.spread_entry.variables[name].set(value)

    def test_arbitrary_chain_prices_feed_primary_template_without_recording_or_submitting(self):
        self.choose_chain()
        self.choose_strikes()
        self.assertEqual(MonitoredSnapshot(), self.source)
        self.assertEqual("Call mid", self.panel.table.heading("cmid", "text"))
        self.assertEqual("11.0000", self.panel.table.set("100", "cmid"))
        self.assertEqual("6.0000", self.panel.table.set("110", "pmid"))
        self.assertEqual([], self.tab.legs)
        self.assertEqual("", self.tab.limit.get())
        self.assertFalse(self.tab.spread_entry.preview.get_children())
        self.choose_template(buy_strike="100", sell_strike="110")
        self.assertEqual("MSFT", self.tab.legs[0].key.symbol)
        self.assertEqual([100, 110], [leg.key.strike for leg in self.tab.legs])
        self.assertEqual(Decimal(5), Decimal(self.tab.limit.get()))
        self.assertIn("MSFT", self.tab.spread_entry.variables["series"].get())
        self.panel.session.watch.assert_called_with([self.panel.active])
        self.confirm.assert_not_called()
        self.tab.broker.prepare.assert_not_called()
        self.tab.broker.placeOrder.assert_not_called()

    def test_calendar_diagonal_use_all_listed_expirations_and_subscribe_partial_legs_immediately(self):
        self.choose_chain()
        self.panel.catalog["MSFT", "USD"] = [self.chain]
        self.choose_strikes()
        self.root.deiconify()
        self.tab._open_ticket()
        self.root.update()
        entry = self.tab.spread_entry
        self.assertEqual(self.chain.expirations, entry.boxes["buy_expiry"].cget("values"))
        self.choose_template(strategy="Diagonal", buy_expiry=FAR.expiration,
                             sell_expiry=NEAR.expiration, buy_strike="110")
        active, saved = self.panel.session.track.call_args.args
        self.assertEqual([(FAR.expiration, 110., "C")],
                         [(key.expiration, key.strike, key.right) for key in active])
        self.assertFalse(saved)
        self.assertFalse(self.tab.legs)
        self.choose_template(sell_strike="100")
        active, _ = self.panel.session.track.call_args.args
        self.assertEqual({(FAR.expiration, 110.), (NEAR.expiration, 100.)},
                         {(key.expiration, key.strike) for key in active})
        self.assertEqual(2, len(self.tab.legs))
        now = timestamp(utc_now())
        far = next(key for key in active if key.expiration == FAR.expiration)
        self.quotes.append(Quote(far, bid=15, ask=17, bid_at=now, ask_at=now, data_type="Live"))
        self.tab.refresh_prices()
        self.assertEqual(Decimal(5), self.tab.current_estimate.mid)
        self.assertEqual("15", entry.preview.set("0", "bid"))
        self.choose_template(strategy="Calendar", strike="100")
        active, _ = self.panel.session.track.call_args.args
        self.assertEqual({(FAR.expiration, 100.), (NEAR.expiration, 100.)},
                         {(key.expiration, key.strike) for key in active})
        self.assertEqual(NEAR.expiration, self.panel.expiration.get())
        self.tab.broker.placeOrder.assert_not_called()
        self.confirm.assert_not_called()

    def test_repeated_draft_refreshes_do_not_enqueue_duplicate_tracking(self):
        self.choose_chain()
        self.choose_strikes()
        self.root.deiconify()
        self.tab._open_ticket()
        self.root.update()
        self.choose_template(buy_strike="100", sell_strike="110")
        keys = self.panel.tracked[0]
        self.assertEqual(2, len(keys))
        before = self.panel.session.track.call_count
        self.tab.refresh_prices()
        self.tab.refresh_prices()
        self.assertEqual(before, self.panel.session.track.call_count)
        self.assertEqual(set(keys), {leg.key for leg in self.tab.legs})

    def test_retained_capacity_shortage_remains_visible_after_batch_progress(self):
        self.panel.session = self.fake_session()
        self.panel.emit("retention", (5, 2))
        self.panel.emit("batch", {"symbol": "", "expiration": "", "page": 0, "total": 0, "phase": "idle"})
        self.panel.poll()
        self.assertIn("5 retained leg streams required; 2 available", self.panel.status.get())
        self.panel.poll()
        self.assertIn("Quote capacity shortage", self.panel.status.get())

    def test_single_click_on_displayed_call_put_bid_ask_opens_correct_ticket_without_submitting(self):
        self.choose_chain()
        self.choose_strikes()
        self.root.deiconify()
        self.root.geometry("1250x900")
        self.root.update()
        for table, column, right, action, limit in (
            (self.panel.table, "#1", "C", "SELL", "10"),
            (self.panel.table, "#2", "C", "BUY", "12"),
            (self.panel.put_table, "#1", "P", "SELL", "10"),
            (self.panel.put_table, "#2", "P", "BUY", "12"),
        ):
            with self.subTest(right=right, action=action):
                x, y, width, height = table.bbox("100", column)
                table.event_generate("<ButtonRelease-1>", x=x + width // 2, y=y + height // 2)
                self.root.update()
                dialog = self.tab.option_dialog
                self.assertTrue(dialog.winfo_viewable())
                self.assertEqual((right, action, 100, NEAR.expiration),
                                 (dialog.key.right, dialog.action, dialog.key.strike, dialog.key.expiration))
                self.assertEqual(limit, dialog.limit.get())
        original = self.tab.option_dialog
        x, y, width, height = self.panel.table.bbox("100", "#3")
        self.panel.table.event_generate("<ButtonRelease-1>", x=x + width // 2, y=y + height // 2)
        self.assertIs(original, self.tab.option_dialog)
        self.panel.table.configure(displaycolumns=("cask", "cbid", "cmid", "cdelta", "cgamma", "civ"))
        self.root.update()
        x, y, width, height = self.panel.table.bbox("100", "#1")
        self.panel.table.event_generate("<ButtonRelease-1>", x=x + width // 2, y=y + height // 2)
        self.assertEqual("BUY", self.tab.option_dialog.action)
        self.confirm.assert_not_called()
        self.tab.broker.prepare_option.assert_not_called()
        self.tab.broker.placeOrder.assert_not_called()

    def test_streaming_ticks_update_order_midpoint_without_csv_or_moving_manual_limit(self):
        self.choose_chain()
        self.choose_strikes()
        self.choose_template(buy_strike="100", sell_strike="110")
        self.assertEqual(Decimal(5), self.tab.current_estimate.mid)
        self.assertTrue(self.tab.follow_mid.get())
        quote = next(quote for quote in self.quotes if quote.key.strike == 100 and quote.key.right == "C")
        quote.bid, quote.ask = 14, 16
        self.tab.next_price_refresh = 0
        self.tab._poll()
        self.assertEqual(Decimal(9), self.tab.current_estimate.mid)
        self.assertIn("9.0000 DEBIT", self.tab.mid_summary.get())
        self.assertFalse(self.tab.quote_tree.get_children())
        self.assertEqual("15.0000", self.tab.draft_tree.set("0", "mid"))
        self.assertEqual(Decimal(9), Decimal(self.tab.limit.get()))
        self.tab.limit.set("4.75")
        self.assertFalse(self.tab.follow_mid.get())
        quote.bid, quote.ask = 18, 20
        self.tab.refresh_prices()
        self.assertEqual(Decimal(13), self.tab.current_estimate.mid)
        self.assertEqual("4.75", self.tab.limit.get())
        self.tab._use_mid()
        self.assertTrue(self.tab.follow_mid.get())
        self.assertEqual(Decimal(13), Decimal(self.tab.limit.get()))
        quote.bid, quote.ask = 20, 22
        self.tab.refresh_prices()
        self.assertEqual(Decimal(15), Decimal(self.tab.limit.get()))
        self.assertEqual(MonitoredSnapshot(), self.source)
        self.tab.broker.placeOrder.assert_not_called()

    def test_stock_stream_refreshes_quote_panel_recovers_reference_and_does_not_recenter_on_ticks(self):
        self.choose_chain()
        self.panel.display_stock = "MSFT", "USD"
        self.panel.reference_errors["MSFT", "USD"] = "Stock price unavailable."
        self.panel.active = None
        stream = Mock(return_value=("MSFT", "USD", StockQuote(bid=109, ask=111, last=110,
                                                            data_type="Live"), True, ""))
        self.panel.session.stock_snapshot = stream
        self.panel.refresh_quotes()
        self.tab.refresh_prices()
        self.assertEqual((100., 110., 120.), self.panel.active.strikes)
        self.assertNotIn(("MSFT", "USD"), self.panel.reference_errors)
        self.assertIn("Live | Streaming", self.tab.quote_tree.set("stock", "source"))
        self.assertIn("Underlying MSFT: 110 USD", self.tab.underlying_summary.get())
        self.assertIn("Streaming", self.tab.underlying_summary.get())
        selection = self.panel.active
        stream.return_value = ("MSFT", "USD", StockQuote(bid=119, ask=121, last=120, data_type="Live"), True, "")
        self.tab.refresh_prices()
        self.assertEqual("120.0", self.tab.quote_tree.set("stock", "mid"))
        self.assertIn("Underlying MSFT: 120 USD", self.tab.underlying_summary.get())
        self.assertEqual(selection, self.panel.active)
        stream.return_value = (*stream.return_value[:3], False, "")
        self.tab.refresh_prices()
        self.assertIn("Cached", self.tab.quote_tree.set("stock", "source"))
        self.assertIn("Cached", self.tab.underlying_summary.get())
        self.panel.references["AAPL", "USD"] = StockQuote(last=200, data_type="Frozen")
        self.tab._apply_spread(spread_legs("Vertical", NEAR.contracts()[::2][:2]))
        self.assertIn("Underlying AAPL: 200 USD", self.tab.underlying_summary.get())
        self.assertIn("Cached / not active stock", self.tab.underlying_summary.get())

    def test_cached_stocks_keep_live_underlying_references_and_show_eviction(self):
        self.choose_chain()
        self.choose_strikes()
        self.panel.display_stock = "MSFT", "USD"
        results = [
            ("MSFT", "USD", StockQuote(last=110, data_type="Live"), True, ""),
            ("AAPL", "USD", StockQuote(last=200, data_type="Live"), True, ""),
        ]
        self.panel.session.stock_snapshot = lambda: results[0]
        self.panel.session.stock_snapshots = lambda: tuple(results)
        self.tab._apply_custom_spread(spread_legs("Vertical", NEAR.contracts()[::2][:2]))
        self.assertIn("Underlying AAPL: 200 USD", self.tab.underlying_summary.get())
        self.assertIn("Live | Streaming", self.tab.underlying_summary.get())
        results[1] = ("AAPL", "USD", StockQuote(last=201, data_type="Live"), True, "")
        self.tab.refresh_prices()
        self.assertIn("Underlying AAPL: 201 USD", self.tab.underlying_summary.get())
        self.assertIn("Streaming", self.tab.underlying_summary.get())
        results.pop()
        self.tab.refresh_prices()
        self.assertIn("Underlying AAPL: 201 USD", self.tab.underlying_summary.get())
        self.assertIn("Cached / paused / stopped", self.tab.underlying_summary.get())
        self.tab.broker.placeOrder.assert_not_called()

    def test_warm_strikes_outside_current_window_remain_available_and_streaming(self):
        self.choose_chain()
        self.choose_strikes()
        warm = [quote for quote in self.quotes if quote.key.strike == 100]
        self.choose_strikes((1, 2))
        self.quotes.extend(warm)
        self.panel.session.cached_selections = lambda: [
            self.chain.selection(NEAR.expiration, (100.,))
        ]
        source = self.panel.snapshot()
        self.assertEqual((110., 120.), self.panel.active.strikes)
        for quote in warm:
            price = source.price_for(quote.key)
            self.assertIsNotNone(price)
            self.assertEqual((Decimal(10), Decimal(12)), price.bid_ask)
            self.assertFalse(price.cached)
        self.panel.session.stop_event.set()
        source = self.panel.snapshot()
        self.assertTrue(all(source.price_for(quote.key).cached for quote in warm))

    def test_trading_widgets_have_scoped_dark_labels_and_white_black_inputs(self):
        style = ttk.Style(self.root)
        self.assertEqual("#ffffff", style.lookup(self.tab.trade_button["style"], "foreground"))
        self.assertEqual("#0b0d12", style.lookup(self.panel["style"], "background"))
        for widget in (self.panel.symbol_entry, self.tab.account_box, self.panel.series_box):
            self.assertEqual("#000000", style.lookup(widget["style"], "foreground", ("readonly",)))
            self.assertEqual("#ffffff", style.lookup(widget["style"], "fieldbackground", ("readonly",)))
        popup = self.root.tk.call("ttk::combobox::PopdownWindow", str(self.panel.series_box))
        self.assertEqual("#000000", self.root.tk.call(f"{popup}.f.l", "cget", "-foreground"))
        self.assertEqual("#ffffff", self.root.tk.call(f"{popup}.f.l", "cget", "-background"))
        self.assertNotEqual("#0b0d12", style.lookup("TFrame", "background"))
        preview_style = self.tab.spread_entry.preview["style"]
        self.assertEqual("Desk.treefield", style.layout(preview_style)[0][0])
        self.assertEqual("#10131a", style.lookup(preview_style, "fieldbackground"))
        self.assertEqual("#ffffff", style.lookup(preview_style, "foreground"))

    def test_near_and_far_expiration_caches_remain_available_for_calendars_after_stop(self):
        self.choose_chain()
        self.choose_strikes()
        self.panel.expiration.set(FAR.expiration)
        self.panel._choose_expiry()
        self.choose_strikes()
        self.assertEqual(2, len(self.panel.known))
        self.tab.spread_entry.variables["strategy"].set("Calendar")
        self.choose_template(strike="100")
        self.assertEqual({NEAR.expiration, FAR.expiration}, {leg.key.expiration for leg in self.tab.legs})
        self.panel.stop()
        self.panel.session.thread.is_alive.return_value = False
        self.tab.refresh_prices()
        self.assertIsNotNone(self.tab.current_estimate)
        self.assertEqual(2, len(self.panel.snapshot().selections))
        self.assertIn("stopped/disconnected", self.tab.mid_summary.get())
        self.assertTrue(all(price.cached for price in self.panel.snapshot().prices.values()))
        self.confirm.assert_not_called()

    def test_chain_updates_do_not_replace_custom_drafts_and_prepare_disables_inline_changes(self):
        self.tab.symbol.set("MSFT")
        self.tab.expiration.set(NEAR.expiration)
        self.tab.strike.set("100")
        self.tab._add_leg()
        self.tab.strike.set("110")
        self.tab.action.set("SELL")
        self.tab._add_leg()
        legs = list(self.tab.legs)
        self.tab.limit.set("2.50")
        self.choose_chain()
        self.choose_strikes((0, 1, 2))
        self.assertEqual(legs, self.tab.legs)
        self.assertEqual("2.50", self.tab.limit.get())
        self.tab.entry_tabs.select(0)
        self.choose_template(buy_strike="100", sell_strike="110")
        self.tab._entry_changed()
        self.tab.busy = True
        self.tab._controls()
        self.assertEqual("disabled", str(self.tab.spread_entry.boxes["strategy"]["state"]))
        self.assertEqual(str(self.tab.template_page), self.tab.entry_tabs.select())
        self.panel._clear()
        self.tab.refresh_prices()
        self.assertTrue(self.tab.template_dirty)
        self.assertTrue(self.tab.legs)
        self.tab.busy = False
        self.tab.refresh_prices()
        self.assertFalse(self.tab.template_dirty)
        self.assertEqual([], self.tab.legs)

    def test_inline_user_changes_overwrite_manual_limit_but_quote_updates_do_not(self):
        self.source = snapshot()
        self.tab.refresh_prices()
        self.choose_template(buy_strike="100", sell_strike="110")
        self.assertEqual(Decimal(5), Decimal(self.tab.limit.get()))
        self.tab.limit.set("999")
        self.tab.refresh_prices()
        self.assertEqual("999", self.tab.limit.get())
        self.tab.spread_entry.variables["sell_strike"].set("120")
        self.assertEqual(Decimal(8), Decimal(self.tab.limit.get()))
        for kind in ("Calendar", "Diagonal", "Butterfly", "Vertical"):
            self.tab.limit.set("999")
            self.tab.spread_entry.variables["strategy"].set(kind)
            if kind == "Calendar":
                self.choose_template(strike="100")
            elif kind == "Butterfly":
                self.choose_template(lower="100", body="110", upper="120")
            self.assertNotEqual("999", self.tab.limit.get(), kind)
            self.assertEqual(3 if kind == "Butterfly" else 2, len(self.tab.legs))
        self.assertEqual(Decimal(8), Decimal(self.tab.limit.get()))
        self.confirm.assert_not_called()

    def test_invalid_inline_selection_clears_previous_draft_instead_of_submitting_it(self):
        self.source = snapshot()
        self.tab.refresh_prices()
        self.tab.connected = True
        self.tab.spread_entry.variables["strategy"].set("Calendar")
        self.choose_template(strike="100")
        self.assertEqual(2, len(self.tab.legs))
        self.tab.spread_entry.variables["buy_expiry"].set(NEAR.expiration)
        self.assertEqual([], self.tab.legs)
        self.assertEqual("", self.tab.limit.get())
        self.assertIn("different expirations", self.tab.mid_summary.get())
        self.assertEqual("disabled", str(self.tab.submit_button["state"]))
        self.source = MonitoredSnapshot()
        self.tab.refresh_prices()
        self.assertEqual([], self.tab.legs)
        self.confirm.assert_not_called()

    def test_merged_sources_do_not_invent_unselected_call_put_combinations(self):
        self.source = snapshot((
            replace(NEAR, strikes=(100.,), rights=("C",)),
            replace(NEAR, strikes=(110.,), rights=("P",)),
        ))
        merged = self.tab._price_snapshot()
        self.assertEqual({(100., "C"), (110., "P")},
                         {(key.strike, key.right) for selection in merged.selections for key in selection.contracts()})
        self.tab.refresh_prices()
        self.assertEqual(("100",), self.tab.spread_entry.boxes["buy_strike"].cget("values"))
        self.assertFalse(self.tab.legs)

    def test_load_uses_independent_client_and_rejects_collision(self):
        self.panel.symbol.set("MSFT")
        self.panel.client.set("20")
        session = self.fake_session()
        with patch("option_recorder.chain_ui.ChainSession", return_value=session) as create:
            self.panel._load()
            create.assert_not_called()
            self.assertIn("distinct", self.error.call_args.args[1])
            self.error.reset_mock()
            self.panel.client.set("21")
            self.panel._load()
            self.assertEqual(21, create.call_args.args[0].client_id)
            session.start.assert_called_once()
            session.load.assert_called_once_with(1, "MSFT", "USD")
            self.panel.emit("chains", (1, "MSFT", [self.chain], ""))
            self.panel.poll()
            self.assertEqual(self.chain.expirations, self.panel.expiry_box.cget("values"))
            self.assertEqual(("100", "110", "120"), self.panel.strikes.get(0, "end"))
            self.error.assert_not_called()

    def test_controls_fit_actual_application_at_default_and_minimum_sizes(self):
        self.tab.close()
        deadline = time.monotonic() + 2
        while not self.tab.closed and time.monotonic() < deadline:
            time.sleep(.01)
        self.tab.destroy()
        for callback in self.root.tk.splitlist(self.root.tk.call("after", "info")):
            self.root.after_cancel(callback)
        with patch("option_recorder.ui.load_settings", return_value=Settings()):
            app = Application(self.root)
        self.tab = app.trading
        self.tab.monitored_snapshot = snapshot
        self.tab.refresh_prices()
        app.notebook.select(self.tab)
        self.root.deiconify()
        for geometry in ("1250x900", "1000x750"):
            self.root.geometry(geometry)
            for strategy in ("Vertical", "Calendar", "Diagonal", "Butterfly"):
                self.tab.spread_entry.variables["strategy"].set(strategy)
                self.root.update()
                widgets = (
                    self.tab.trade_button, self.tab.quote_tree, self.tab.chain_panel.load_button,
                    self.tab.chain_panel.table, self.tab.chain_panel.strike_table,
                    self.tab.chain_panel.put_table, app.current_request_label,
                )
                for widget in widgets:
                    with self.subTest(geometry=geometry, strategy=strategy, widget=str(widget)):
                        self.assertTrue(widget.winfo_viewable())
                        self.assertLessEqual(widget.winfo_rootx() + widget.winfo_width(),
                                             self.root.winfo_rootx() + self.root.winfo_width())
                        self.assertLessEqual(widget.winfo_rooty() + widget.winfo_height(),
                                             self.root.winfo_rooty() + self.root.winfo_height())
            self.tab.workspace_tabs.select(1)
            self.root.update()
            for widget in (self.tab.order_tree, self.tab.cancel_button, self.tab.resend_button):
                self.assertTrue(widget.winfo_viewable())
                self.assertLessEqual(widget.winfo_rooty() + widget.winfo_height(),
                                     self.root.winfo_rooty() + self.root.winfo_height())
            self.tab.workspace_tabs.select(0)
        self.assertFalse(self.tab.trade_ticket.winfo_viewable())
        self.tab.trade_button.invoke()
        self.tab.trade_ticket.geometry("900x480")
        for strategy in ("Vertical", "Calendar", "Diagonal", "Butterfly"):
            self.tab.spread_entry.variables["strategy"].set(strategy)
            self.root.update()
            for widget in (self.tab.submit_button, self.tab.mid_button,
                           self.tab.spread_entry.boxes["series"], self.tab.spread_entry.preview):
                self.assertTrue(widget.winfo_viewable(), (strategy, widget))
                self.assertLessEqual(widget.winfo_rootx() + widget.winfo_width(),
                                     self.tab.trade_ticket.winfo_rootx() + self.tab.trade_ticket.winfo_width())
                self.assertLessEqual(widget.winfo_rooty() + widget.winfo_height(),
                                     self.tab.trade_ticket.winfo_rooty() + self.tab.trade_ticket.winfo_height())
        self.tab.entry_tabs.select(1)
        self.root.update()
        self.assertTrue(self.tab.leg_tree.winfo_viewable())
        self.tab.trade_ticket.withdraw()
        self.tab.entry_tabs.select(0)
        self.choose_template(strategy="Vertical", buy_strike="100", sell_strike="110")
        self.assertTrue(self.tab.legs)

    def test_stock_tabs_reload_only_selected_stock_and_ignore_old_lookup_results(self):
        self.choose_chain()
        self.choose_strikes()
        other = OptionChain("TSLA", "USD", "TSLA", "100", self.chain.expirations,
                            tuple(float(value) for value in range(100, 305, 5)))
        self.panel.catalog = {("MSFT", "USD"): [self.chain], ("TSLA", "USD"): [other]}
        self.panel.display_stock = "MSFT", "USD"
        self.tab.refresh_prices()
        self.panel._open_configuration()
        self.tab.stock_tabs.select(self.tab.stock_pages["TSLA", "USD"])
        self.root.update()
        self.assertFalse(self.panel.picker.winfo_viewable())
        self.assertIsNone(self.panel.active)
        self.panel.session.load.assert_called_once_with(1, "TSLA", "USD")
        self.panel.emit("chains", (0, "MSFT", [self.chain], ""))
        self.panel.emit("reference", (1, "TSLA", "USD", StockQuote(last=214, data_type="Frozen"), ""))
        self.panel.emit("chains", (1, "TSLA", [other], ""))
        self.panel.poll()
        self.assertEqual("TSLA", self.panel.active.symbol)
        self.assertEqual(tuple(float(value) for value in range(165, 270, 5)), self.panel.active.strikes)
        self.panel.session.watch.assert_called_with([self.panel.active])
        self.assertTrue(any(selection.symbol == "MSFT" for selection in self.panel.known.values()))
        self.assertEqual({"TSLA"}, {selection.symbol for selection in self.panel.session.watch.call_args.args[0]})
        self.panel.wings.set("2")
        self.panel.chain_mode.set("Automatic")
        self.panel._apply_configuration()
        self.assertEqual((205., 210., 215., 220., 225.), self.panel.active.strikes)
        for generation, stock, chain, reference in (
            (2, "MSFT", self.chain, 110), (3, "TSLA", other, 221)
        ):
            self.tab.stock_tabs.select(self.tab.stock_pages[stock, "USD"])
            self.root.update()
            self.panel.emit("reference", (generation, stock, "USD", StockQuote(last=reference), ""))
            self.panel.emit("chains", (generation, stock, [chain], ""))
            self.panel.poll()
            self.tab.refresh_prices()
        self.assertEqual((210., 215., 220., 225., 230.), self.panel.active.strikes)
        self.confirm.assert_not_called()

    def test_missing_stock_reference_does_not_invent_an_automatic_chain(self):
        self.choose_chain()
        self.panel.symbol.set("MSFT")
        self.panel.display_stock = "MSFT", "USD"
        self.panel.generation = 1
        self.panel.emit("reference", (1, "MSFT", "USD", None, "Stock price unavailable."))
        self.panel.emit("chains", (1, "MSFT", [self.chain], ""))
        self.panel.poll()
        self.assertIsNone(self.panel.active)
        self.assertIn("manual", self.panel.status.get())
        self.panel.emit("batch", {"symbol": "", "expiration": "", "phase": "idle", "page": 0, "total": 0})
        self.panel.poll()
        self.assertIn("Stock price unavailable", self.panel.status.get())
        self.panel.session.watch.assert_called_with([])
        self.panel.chain_mode.set("Manual")
        self.panel.strikes.selection_set(0)
        self.panel._apply_configuration()
        self.assertEqual((100.,), self.panel.active.strikes)

    def test_expiration_tabs_cancel_reload_and_reapply_manual_stock_configuration(self):
        self.choose_chain()
        self.choose_strikes()
        self.panel.display_stock = "MSFT", "USD"
        self.panel.references["MSFT", "USD"] = StockQuote(last=110)
        self.panel.chain_mode.set("Manual")
        self.panel.strikes.selection_clear(0, "end")
        self.panel.strikes.selection_set(0)
        self.panel.strikes.selection_set(2)
        self.panel._apply_configuration()
        self.assertEqual((100., 120.), self.panel.active.strikes)
        self.panel.expiry_tabs.select(self.panel.expiry_pages[FAR.expiration])
        self.root.update()
        self.assertIsNone(self.panel.active)
        self.panel.session.load.assert_called_with(1, "MSFT", "USD")
        self.panel.emit("reference", (1, "MSFT", "USD", StockQuote(last=120), ""))
        self.panel.emit("chains", (1, "MSFT", [self.chain], ""))
        self.panel.poll()
        self.assertEqual(FAR.expiration, self.panel.active.expiration)
        self.assertEqual((100., 120.), self.panel.active.strikes)
        self.panel.session.watch.assert_called_with([self.panel.active])
        self.assertTrue(any(selection.expiration == NEAR.expiration for selection in self.panel.known.values()))

    def test_mirrored_tables_align_and_keep_scroll_position_during_refresh(self):
        self.choose_chain()
        self.chain = replace(self.chain, strikes=tuple(float(value) for value in range(100, 160)))
        self.panel.chains = {self.chain.label: self.chain}
        self.panel._choose_series()
        self.choose_strikes(tuple(range(60)))
        self.root.deiconify()
        self.root.geometry("1000x750")
        self.root.update()
        tables = self.panel.table, self.panel.strike_table, self.panel.put_table
        self.panel._yview("moveto", .5)
        self.root.update()
        self.assertEqual(1, len({table.get_children() for table in tables}))
        before = [table.yview()[0] for table in tables]
        self.panel.refresh_quotes()
        self.root.update()
        for index, table in enumerate(tables):
            self.assertAlmostEqual(before[index], table.yview()[0], places=2)
            self.assertAlmostEqual(tables[0].yview()[0], table.yview()[0], places=2)
        self.assertLess(self.panel.table.winfo_rootx(), self.panel.strike_table.winfo_rootx())
        self.assertLess(self.panel.strike_table.winfo_rootx(), self.panel.put_table.winfo_rootx())


if __name__ == "__main__":
    unittest.main()
