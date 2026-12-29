import copy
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

from option_recorder.broker import StockQuote
from option_recorder.chain import OptionChain
from option_recorder.core import Settings
from option_recorder.trading import ComboTicket, TradingBroker
from option_recorder.trading_ui import TradingTab
from option_recorder.spread_history import SpreadHistory
from option_recorder.spreads import MonitoredSnapshot, spread_legs
from test_spreads import NEAR, snapshot


class TradingDesktopTests(unittest.TestCase):
    def setUp(self):
        self.root = tk.Tk()
        self.root.withdraw()
        self.tab = TradingTab(self.root, lambda: Settings())
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.tab.history = SpreadHistory(Path(directory) / "spreads.json")
        self.tab.pack(fill="both", expand=True)
        self.broker = TradingBroker(self.tab.emit)
        self.broker.clientId = 20
        self.broker.accounts = ("U1234567",)
        self.broker.nextValidId(50)
        connected = patch.object(self.broker, "isConnected", return_value=True)
        connected.start()
        self.addCleanup(connected.stop)
        self.broker.placeOrder = Mock()
        self.broker.cancelOrder = Mock()
        self.broker.reqContractDetails = Mock(side_effect=self.resolve)
        self.tab.broker = self.broker
        self.tab.connected = True
        self.tab.account.set("U1234567")
        self.tab.limit.set("1.25")
        self.tab.quantity.set("3")
        errors = patch("option_recorder.trading_ui.messagebox.showerror")
        self.error = errors.start()
        self.addCleanup(errors.stop)
        confirm = patch("option_recorder.trading_ui.messagebox.askyesno", return_value=False)
        self.confirm = confirm.start()
        self.addCleanup(confirm.stop)

    def tearDown(self):
        self.tab.cancel_event.set()
        if self.tab.worker:
            self.tab.worker.join(3)
        self.broker.close()
        for callback in self.root.tk.splitlist(self.root.tk.call("after", "info")):
            self.root.after_cancel(callback)
        self.root.destroy()

    def resolve(self, req_id, contract):
        match = copy.deepcopy(contract)
        match.conId = int(contract.strike * 100)
        match.localSymbol = f"AAPL C{contract.strike}"
        self.broker.contractDetails(req_id, SimpleNamespace(contract=match))
        self.broker.contractDetailsEnd(req_id)

    def pump(self, predicate):
        deadline = time.monotonic() + 4
        while not predicate() and time.monotonic() < deadline:
            self.root.update()
            time.sleep(.02)
        self.assertTrue(predicate(), self.tab.status.get())

    def build_ticket(self):
        self.tab.symbol.set("AAPL")
        self.tab.expiration.set("2027-01-15")
        self.tab.strike.set("200")
        self.tab._add_leg()
        self.tab.strike.set("210")
        self.tab.action.set("SELL")
        self.tab._add_leg()
        self.tab.limit.set("1.25")
        self.error.assert_not_called()

    def show_saved_history(self):
        self.root.deiconify()
        self.root.geometry("1000x750")
        self.tab._open_ticket()
        self.tab.entry_tabs.select(self.tab.history_page)
        self.root.update()
        self.tab._refresh_saved_spreads()
        self.tab.history_tree.focus_force()
        self.root.update()

    def show_spread_ticket(self):
        self.root.deiconify()
        self.tab._open_ticket()
        self.root.update()

    def show_deletable_quotes(self):
        if not self.tab.legs:
            self.build_ticket()
        original = self.tab._ticket()
        opposite = replace(original, legs=tuple(replace(leg, action="SELL" if leg.action == "BUY" else "BUY")
                                                for leg in original.legs))
        far = replace(original, legs=tuple(replace(leg, key=replace(leg.key, expiration="2027-02-19"))
                                           for leg in original.legs))
        self.tab.history.record(original)
        self.tab.history.record(opposite)
        self.tab._display_saved_spreads(self.tab.history.record(far))
        self.tab.chain_panel.references["AAPL", "USD"] = StockQuote(bid=220, ask=222, data_type="Live")
        self.tab.refresh_prices()
        self.root.deiconify()
        self.root.geometry("1250x900")
        self.root.update()
        self.tab.quote_tree.focus_force()
        self.root.update()
        return original, opposite, far

    def status(self, order_id, status, filled=0, remaining=3):
        self.broker.orderStatus(order_id, status, filled, remaining, 1.25, 100, 0, 1.25, 20, "", 0)

    def place_and_ack(self):
        self.build_ticket()
        self.confirm.return_value = True
        self.tab._review()
        self.pump(lambda: self.broker.placeOrder.call_count == 1 and not self.tab.busy)
        order_id, contract, order = self.broker.placeOrder.call_args.args
        self.broker.openOrder(order_id, contract, order, SimpleNamespace(status="Submitted"))
        self.status(order_id, "Submitted")
        self.pump(lambda: self.tab.records.get(f"20:{order_id}", None) is not None
                  and self.tab.records[f"20:{order_id}"].status == "Submitted"
                  and not self.tab.records[f"20:{order_id}"].pending)
        self.tab.order_tree.selection_set(f"20:{order_id}")
        self.tab._order_selected()
        return order_id

    def test_declined_live_confirmation_places_no_order(self):
        self.build_ticket()
        self.show_spread_ticket()
        self.tab._review()
        self.pump(lambda: self.confirm.called and not self.tab.busy)
        self.broker.placeOrder.assert_not_called()
        self.assertFalse(self.broker.prepared)
        self.assertIn("LIVE account: U1234567", self.confirm.call_args.args[1])
        self.assertEqual("no", self.confirm.call_args.kwargs["default"])
        self.assertEqual((), self.tab.history.load())
        self.assertEqual("normal", self.tab.trade_ticket.state())

    def test_saved_quote_bid_ask_retrades_debit_credit_and_ratio_structures_without_submitting(self):
        source = snapshot((NEAR,))
        self.tab.monitored_snapshot = lambda: source
        keys = [key for key in NEAR.contracts() if key.right == "C"]
        for reverse, ratios, expected in (
            (False, (1, 1), {"bid": ("CREDIT", "3.0000"), "ask": ("DEBIT", "7.0000")}),
            (True, (1, 1), {"bid": ("DEBIT", "7.0000"), "ask": ("CREDIT", "3.0000")}),
            (False, (1, 2), {"bid": ("DEBIT", "4.0000"), "ask": ("DEBIT", "2.0000")}),
        ):
            legs = spread_legs("Vertical", keys[:2], reverse)
            legs = tuple(replace(leg, ratio=ratio, key=replace(leg.key, exchange="CBOE"))
                         for leg, ratio in zip(legs, ratios))
            self.tab._display_saved_spreads(self.tab.history.record(
                ComboTicket("U1234567", legs, 4, Decimal("1"), tif="GTC")
            )[:1])
            self.tab.refresh_prices()
            self.assertEqual(("spread:0",), self.tab.quote_tree.get_children())
            for column, side in (("#2", "bid"), ("#3", "ask")):
                with self.subTest(reverse=reverse, ratios=ratios, side=side):
                    with patch.object(self.tab.quote_tree, "identify_row", return_value="spread:0"), \
                         patch.object(self.tab.quote_tree, "identify_column", return_value=column):
                        self.tab._spread_quote_clicked(SimpleNamespace(x=1, y=1))
                    actions = [leg.action for leg in legs]
                    if side == "bid":
                        actions = ["SELL" if action == "BUY" else "BUY" for action in actions]
                    self.assertEqual(actions, [leg.action for leg in self.tab.legs])
                    self.assertEqual(list(ratios), [leg.ratio for leg in self.tab.legs])
                    self.assertEqual(expected[side], (self.tab.net.get(), self.tab.limit.get()))
                    self.assertEqual(("4", "GTC", "CBOE"),
                                     (self.tab.quantity.get(), self.tab.tif.get(), self.tab.route.get()))
                    self.assertFalse(self.tab.follow_mid.get())
                    self.tab.refresh_prices()
                    self.assertEqual(expected[side][1], self.tab.limit.get())
        self.broker.placeOrder.assert_not_called()
        self.confirm.assert_not_called()
        self.error.assert_not_called()

    def test_saved_quote_click_respects_reordered_columns_and_missing_prices(self):
        source = snapshot((NEAR,))
        self.tab.monitored_snapshot = lambda: source
        keys = [key for key in NEAR.contracts() if key.right == "C"]
        legs = tuple(replace(leg, key=replace(leg.key, exchange="CBOE"))
                     for leg in spread_legs("Vertical", keys[:2]))
        self.tab._display_saved_spreads(self.tab.history.record(
            ComboTicket("U1234567", legs, 1, Decimal("1"))
        ))
        self.tab.refresh_prices()
        self.tab.quote_tree.configure(displaycolumns=("instrument", "ask", "bid", "mid", "age", "source"))
        with patch.object(self.tab.quote_tree, "identify_row", return_value="spread:0"), \
             patch.object(self.tab.quote_tree, "identify_column", return_value="#2"):
            self.tab._spread_quote_clicked(SimpleNamespace(x=1, y=1))
            self.assertEqual(["BUY", "SELL"], [leg.action for leg in self.tab.legs])
            self.tab.monitored_snapshot = MonitoredSnapshot
            previous = tuple(self.tab.legs)
            self.tab._spread_quote_clicked(SimpleNamespace(x=1, y=1))
            self.assertIn("lack valid bid/ask", self.tab.status.get())
            self.assertEqual(previous, tuple(self.tab.legs))
        self.broker.placeOrder.assert_not_called()

    def test_quote_delete_key_removes_multiple_spreads_but_keeps_stock_draft_and_active_order(self):
        order_id, _ = self.priced_order()
        original, opposite, far = self.show_deletable_quotes()
        active = self.tab.chain_panel.tracked[0]
        tree = self.tab.quote_tree
        tree.selection_set("stock", "spread:0", "spread:2")
        tree.event_generate("<Delete>")
        self.root.update()
        self.assertEqual((opposite.legs,), tuple(saved.legs for saved in self.tab.history.load()))
        self.assertEqual(("stock", "spread:0"), tree.get_children())
        self.assertEqual(("stock",), tree.selection())
        self.assertEqual(("0",), self.tab.history_tree.get_children())
        self.assertEqual(opposite.legs, self.tab.displayed_spreads["0"].legs)
        self.assertEqual(original, self.tab._ticket())
        self.assertEqual(active, self.tab.chain_panel.tracked[0])
        self.assertFalse(any(key.expiration == far.legs[0].key.expiration
                             for key in self.tab.chain_panel.tracked[1]))
        self.assertTrue(self.tab.order_tree.exists(f"20:{order_id}"))
        self.broker.placeOrder.assert_called_once()
        self.broker.cancelOrder.assert_not_called()
        self.error.assert_not_called()

    def test_quote_context_delete_preserves_multiselection_and_new_unrendered_history(self):
        original, _, _ = self.show_deletable_quotes()
        tree = self.tab.quote_tree
        tree.selection_set("spread:0", "spread:1")
        added = replace(original, legs=tuple(replace(leg, key=replace(leg.key, expiration="2027-03-19"))
                                             for leg in original.legs))
        self.tab.saved_spreads = self.tab.history.record(added)
        x, y, width, height = tree.bbox("spread:0", "instrument")
        with patch.object(self.tab.quote_menu, "tk_popup") as popup, \
             patch.object(self.tab.quote_menu, "grab_release") as release:
            tree.event_generate("<Button-3>", x=x + 5, y=y + height // 2)
            popup.assert_called_once()
            release.assert_called_once()
        self.assertEqual(("spread:0", "spread:1"), tree.selection())
        self.tab.quote_menu.invoke("Delete")
        self.assertEqual((added.legs, original.legs),
                         tuple(saved.legs for saved in SpreadHistory(self.tab.history.path).load()))
        self.assertEqual(("stock", "spread:0", "spread:1"), tree.get_children())
        self.assertFalse(tree.selection())
        self.broker.placeOrder.assert_not_called()
        self.broker.cancelOrder.assert_not_called()
        self.error.assert_not_called()

    def test_quote_stock_only_selection_cannot_be_deleted_by_context_or_keyboard(self):
        self.show_deletable_quotes()
        tree = self.tab.quote_tree
        tree.selection_set("stock")
        before = self.tab.history.path.read_bytes()
        x, y, width, height = tree.bbox("stock", "instrument")
        with patch.object(self.tab.quote_menu, "tk_popup"), patch.object(self.tab.quote_menu, "grab_release"), \
             patch.object(self.tab.history, "delete") as delete:
            tree.event_generate("<Button-3>", x=x + 5, y=y + height // 2)
            self.assertEqual("disabled", self.tab.quote_menu.entrycget("Delete", "state"))
            self.tab.quote_menu.invoke("Delete")
            tree.event_generate("<Delete>")
            delete.assert_not_called()
        self.assertTrue(tree.exists("stock"))
        self.assertEqual(before, self.tab.history.path.read_bytes())

    def test_quote_deletion_failure_preserves_file_rows_and_selection(self):
        self.show_deletable_quotes()
        tree = self.tab.quote_tree
        tree.selection_set("spread:0", "spread:1")
        before = self.tab.history.path.read_bytes()
        rows = tree.get_children()
        with patch.object(self.tab.history, "delete", side_effect=OSError("write denied")):
            tree.event_generate("<Delete>")
        self.error.assert_called_once()
        self.assertIn("write denied", self.error.call_args.args[1])
        self.assertIs(self.tab, self.error.call_args.kwargs["parent"])
        self.assertEqual(before, self.tab.history.path.read_bytes())
        self.assertEqual(rows, tree.get_children())
        self.assertEqual(("spread:0", "spread:1"), tree.selection())

    def test_quote_refresh_preserves_selected_spread_identities_when_history_reorders(self):
        original, _, far = self.show_deletable_quotes()
        tree = self.tab.quote_tree
        tree.selection_set("spread:0", "spread:2")
        tree.focus("spread:0")
        self.tab.saved_spreads = self.tab.history.record(original)
        self.tab.refresh_prices()
        self.assertEqual({original.legs, far.legs},
                         {self.tab.quote_spreads[iid].legs for iid in tree.selection()})
        self.assertEqual(far.legs, self.tab.quote_spreads[tree.focus()].legs)
        self.tab._delete_quote_spreads()
        self.assertFalse(tree.selection())
        self.assertTrue(tree.exists("stock"))

    def test_ctrl_shift_quote_clicks_select_without_opening_a_trade(self):
        source = snapshot((NEAR,))
        self.tab.monitored_snapshot = lambda: source
        keys = [key for key in NEAR.contracts() if key.right == "C"]
        legs = tuple(replace(leg, key=replace(leg.key, exchange="CBOE"))
                     for leg in spread_legs("Vertical", keys[:2]))
        self.tab._display_saved_spreads(self.tab.history.record(
            ComboTicket("U1234567", legs, 1, Decimal("1"))
        ))
        self.tab.refresh_prices()
        with patch.object(self.tab.quote_tree, "identify_row", return_value="spread:0"), \
             patch.object(self.tab.quote_tree, "identify_column", return_value="#2"):
            for state in (0x0001, 0x0004, 0x0005):
                with self.subTest(state=state):
                    self.tab._spread_quote_clicked(SimpleNamespace(x=1, y=1, state=state))
                    self.assertFalse(self.tab.legs)
        self.broker.placeOrder.assert_not_called()
        self.confirm.assert_not_called()

    def priced_order(self):
        order_id = self.place_and_ack()
        source = snapshot((NEAR,))
        source = replace(source, selections=tuple(replace(selection, strikes=(200., 210., 220.))
                                                 for selection in source.selections),
                         prices={replace(key, strike=key.strike + 100):
                                 replace(price, key=replace(key, strike=key.strike + 100))
                                 for key, price in source.prices.items()})
        self.tab.monitored_snapshot = lambda: source
        self.pump(lambda: f"20:{order_id}" in self.tab.order_legs)
        self.tab.refresh_prices()
        return order_id, source

    def test_active_mid_updates_reprice_starts_at_mid_and_manual_price_stays_bound_to_original_order(self):
        order_id, source = self.priced_order()
        identity = f"20:{order_id}"
        self.assertEqual("5.0000", self.tab.order_tree.set(identity, "mid"))
        source = replace(source, prices={key: replace(price, bid=14, ask=16) if key.strike == 200 else price
                                         for key, price in source.prices.items()})
        self.tab.monitored_snapshot = lambda: source
        self.tab.refresh_prices()
        self.assertEqual("9.0000", self.tab.order_tree.set(identity, "mid"))
        self.tab.reprice_button.invoke()
        self.assertEqual("9.0000", self.tab.reprice_price.get())
        self.tab.reprice_price.set("8.75")
        _, contract, order = self.broker.placeOrder.call_args.args
        self.broker.openOrder(99, contract, order, SimpleNamespace(status="Submitted"))
        self.pump(lambda: self.tab.order_tree.exists("20:99"))
        self.tab.order_tree.selection_set("20:99")
        self.tab.refresh_prices()
        self.assertEqual("8.75", self.tab.reprice_price.get())
        self.tab.reprice_review_button.invoke()
        self.pump(lambda: self.broker.placeOrder.call_count == 2 and not self.tab.busy)
        self.assertEqual(order_id, self.broker.placeOrder.call_args.args[0])
        self.assertEqual(8.75, self.broker.placeOrder.call_args.args[2].lmtPrice)
        self.assertIsNone(self.tab.reprice_dialog)
        self.error.assert_not_called()

    def test_reprice_fills_during_confirmation_prevent_stale_update_and_release_pins(self):
        order_id, _ = self.priced_order()
        self.tab.reprice_button.invoke()
        self.assertEqual(2, len(self.tab.chain_panel.tracked[0]))

        def filled(*args, **kwargs):
            self.status(order_id, "Filled", 3, 0)
            return True

        self.confirm.side_effect = filled
        self.tab.reprice_review_button.invoke()
        self.pump(lambda: self.error.called and not self.tab.busy)
        self.assertIn("changed", self.error.call_args.args[1])
        self.broker.placeOrder.assert_called_once()
        self.assertEqual((), self.tab.chain_panel.tracked[0])
        self.assertFalse(self.tab.order_tree.exists(f"20:{order_id}"))

    def test_reprice_does_not_substitute_old_limit_when_midpoint_is_unavailable(self):
        order_id = self.place_and_ack()
        self.pump(lambda: f"20:{order_id}" in self.tab.order_legs)
        self.tab.reprice_button.invoke()
        self.assertEqual("", self.tab.reprice_price.get())
        self.assertTrue(self.tab.reprice_dialog.winfo_exists())
        self.broker.placeOrder.assert_called_once()

    def test_limit_price_arrows_edit_all_tickets_without_submitting_orders(self):
        order_id, _ = self.priced_order()
        self.tab.limit.set("1.25")
        self.tab.follow_mid.set(True)
        self.tab.limit_box.event_generate("<<Increment>>")
        self.assertEqual(Decimal("1.26"), Decimal(self.tab.limit.get()))
        self.assertFalse(self.tab.follow_mid.get())
        self.tab.refresh_prices()
        self.assertEqual(Decimal("1.26"), Decimal(self.tab.limit.get()))
        self.tab.reprice_button.invoke()
        self.tab.reprice_price.set("0.00")
        self.tab.reprice_box.event_generate("<<Decrement>>")
        self.assertEqual(Decimal("-0.01"), Decimal(self.tab.reprice_price.get()))
        self.tab.reprice_box.event_generate("<<Increment>>")
        self.assertEqual(Decimal(0), Decimal(self.tab.reprice_price.get()))
        self.tab.reprice_dialog.destroy()
        self.tab._open_option(NEAR.contracts()[0], "BUY")
        dialog = self.tab.option_dialog
        dialog.limit.set("0")
        dialog.limit_box.event_generate("<<Decrement>>")
        self.assertEqual(Decimal(0), Decimal(dialog.limit.get()))
        dialog.limit_box.event_generate("<<Increment>>")
        self.assertEqual(Decimal("0.01"), Decimal(dialog.limit.get()))
        self.status(order_id, "Cancelled", 0, 0)
        self.pump(lambda: not self.tab.order_tree.exists(f"20:{order_id}"))
        self.tab.resend_button.invoke()
        self.tab.new_price.set("-0.10")
        self.tab.resend_price_box.event_generate("<<Decrement>>")
        self.assertEqual(Decimal("-0.11"), Decimal(self.tab.new_price.get()))
        self.broker.placeOrder.assert_called_once()
        self.broker.cancelOrder.assert_not_called()
        self.error.assert_not_called()

    def test_single_option_ticket_requires_confirmation_and_uses_clicked_price(self):
        source = snapshot()
        self.tab.monitored_snapshot = lambda: source
        key = next(key for key in NEAR.contracts() if key.right == "C")
        self.tab._open_option(key, "SELL")
        dialog = self.tab.option_dialog
        self.assertEqual("10", dialog.limit.get())
        self.broker.placeOrder.assert_not_called()
        dialog._review()
        self.pump(lambda: self.confirm.called and not self.tab.busy)
        self.assertIn("SELL 1 x", self.confirm.call_args.args[1])
        self.assertIn("standalone OPT", self.confirm.call_args.args[1])
        self.assertEqual("no", self.confirm.call_args.kwargs["default"])
        self.broker.placeOrder.assert_not_called()
        self.assertTrue(dialog.winfo_exists())
        dialog.limit.set("9.75")
        source = replace(source, prices={
            key: replace(price, bid=14, ask=16) for key, price in source.prices.items()
        })
        self.tab.refresh_prices()
        self.assertIn("Mid 15.0000", dialog.quote.get())
        self.assertEqual("9.75", dialog.limit.get())
        self.confirm.return_value = True
        dialog.quantity.set("2")
        dialog._review()
        self.pump(lambda: self.broker.placeOrder.called and not self.tab.busy)
        order_id, contract, order = self.broker.placeOrder.call_args.args
        self.assertEqual(("OPT", "SELL", 2, 9.75),
                         (contract.secType, order.action, order.totalQuantity, order.lmtPrice))
        self.assertFalse(dialog.winfo_exists())
        self.assertIsNone(self.tab.option_dialog)
        self.tab.refresh_prices()
        self.assertEqual(1, self.broker.placeOrder.call_count)
        self.status(order_id, "Filled", 2, 0)
        self.pump(lambda: not self.tab.order_tree.exists(f"20:{order_id}"))
        self.error.assert_not_called()

    def test_successful_combo_submission_closes_only_spread_ticket_and_preserves_draft(self):
        self.build_ticket()
        self.show_spread_ticket()
        self.tab._open_option(self.tab.legs[0].key, "BUY")
        other_ticket = self.tab.option_dialog
        original = list(self.tab.legs)
        self.confirm.return_value = True
        self.tab._review()
        self.pump(lambda: self.broker.placeOrder.called and not self.tab.busy)
        self.assertEqual("withdrawn", self.tab.trade_ticket.state())
        self.assertTrue(other_ticket.winfo_exists())
        self.assertEqual(original, self.tab.legs)
        self.show_spread_ticket()
        self.assertEqual("normal", self.tab.trade_ticket.state())
        self.assertEqual("1.25", self.tab.limit.get())
        self.broker.placeOrder.assert_called_once()
        self.error.assert_not_called()

    def test_submission_failure_keeps_option_and_spread_tickets_open(self):
        self.build_ticket()
        self.confirm.return_value = True
        self.broker.placeOrder.side_effect = OSError("send failed; outcome unknown")
        for standalone in (False, True):
            with self.subTest(standalone=standalone):
                self.error.reset_mock()
                self.broker.placeOrder.reset_mock()
                if standalone:
                    self.tab._open_option(self.tab.legs[0].key, "SELL")
                    dialog = self.tab.option_dialog
                    dialog.limit.set("2.35")
                    dialog._review()
                else:
                    self.show_spread_ticket()
                    self.tab._review()
                self.pump(lambda: self.error.called and not self.tab.busy)
                self.assertIn("send failed", self.error.call_args.args[1])
                self.broker.placeOrder.assert_called_once()
                if standalone:
                    self.assertTrue(dialog.winfo_exists())
                    self.assertEqual("2.35", dialog.limit.get())
                else:
                    self.assertEqual("normal", self.tab.trade_ticket.state())

    def test_immediately_rejected_single_option_keeps_its_ticket_open(self):
        self.tab._open_option(NEAR.contracts()[0], "BUY")
        dialog = self.tab.option_dialog
        dialog.limit.set("2.35")
        self.confirm.return_value = True
        self.broker.placeOrder.side_effect = lambda order_id, *args: self.broker.error(
            order_id, 201, "Order rejected by exchange"
        )
        dialog._review()
        self.pump(lambda: self.error.called and not self.tab.busy)
        self.assertTrue(dialog.winfo_exists())
        self.assertEqual("2.35", dialog.limit.get())
        self.assertIn("Rejected", self.tab.status.get())
        self.assertFalse(self.tab.order_tree.get_children())
        self.broker.placeOrder.assert_called_once()

    def test_orders_use_dark_colorable_fields_and_white_text_for_normal_and_selected_rows(self):
        order_id = self.place_and_ack()
        style = ttk.Style(self.root)
        name = self.tab.order_tree["style"]
        self.assertEqual("Desk.treefield", style.layout(name)[0][0])
        self.assertIn("fieldbackground", style.element_options("Desk.treefield"))
        self.assertEqual("#10131a", style.lookup(name, "fieldbackground"))
        self.assertEqual("#10131a", style.lookup(name, "background"))
        for state in ((), ("selected",)):
            self.assertEqual("#ffffff", style.lookup(name, "foreground", state))
        self.assertEqual("#151922", style.lookup(name + ".Heading", "background"))
        self.assertEqual("#ffffff", style.lookup(name + ".Heading", "foreground"))
        self.assertFalse(self.tab.order_tree.item(f"20:{order_id}", "tags"))

    def test_delete_key_removes_multiple_saved_spreads_persistently_without_changing_draft(self):
        self.build_ticket()
        original = self.tab._ticket()
        opposite = replace(original, legs=tuple(replace(leg, action="SELL" if leg.action == "BUY" else "BUY")
                                                for leg in original.legs))
        later = replace(original, legs=tuple(replace(leg, key=replace(leg.key, expiration="2027-02-19"))
                                             for leg in original.legs))
        for candidate in (original, opposite, later):
            self.tab.history.record(candidate)
        self.show_saved_history()
        self.tab.history_tree.selection_set("0", "2")
        self.tab.history_tree.event_generate("<Delete>")
        self.root.update()
        self.assertEqual(("0",), self.tab.history_tree.get_children())
        remaining, = SpreadHistory(self.tab.history.path).load()
        self.assertEqual(opposite.legs, remaining.legs)
        self.assertEqual(original, self.tab._ticket())
        self.broker.placeOrder.assert_not_called()
        self.broker.cancelOrder.assert_not_called()
        self.confirm.assert_not_called()
        self.error.assert_not_called()

    def test_right_click_delete_targets_displayed_combination_even_after_new_trade_updates_cache(self):
        self.build_ticket()
        original = self.tab._ticket()
        other = replace(original, legs=tuple(replace(leg, key=replace(leg.key, expiration="2027-02-19"))
                                             for leg in original.legs))
        latest = replace(original, legs=tuple(replace(leg, action="SELL" if leg.action == "BUY" else "BUY")
                                              for leg in original.legs))
        self.tab.history.record(original)
        self.tab.history.record(other)
        self.show_saved_history()
        self.tab.saved_spreads = self.tab.history.record(latest)
        tree = self.tab.history_tree
        tree.selection_set("0")
        x, y, width, height = tree.bbox("1", "combination")
        with patch.object(self.tab.history_menu, "tk_popup") as popup, \
             patch.object(self.tab.history_menu, "grab_release") as release:
            tree.event_generate("<Button-3>", x=x + 5, y=y + height // 2)
            popup.assert_called_once()
            release.assert_called_once()
        self.assertEqual(("1",), tree.selection())
        self.tab.history_menu.invoke("Delete")
        self.assertEqual((latest.legs, other.legs), tuple(record.legs for record in self.tab.history.load()))
        self.assertEqual(original, self.tab._ticket())
        self.broker.placeOrder.assert_not_called()
        self.broker.cancelOrder.assert_not_called()
        self.error.assert_not_called()

    def test_failed_history_deletion_reports_error_and_preserves_rows_and_file(self):
        self.build_ticket()
        self.tab.history.record(self.tab._ticket())
        self.tab._refresh_saved_spreads()
        self.tab.history_tree.selection_set("0")
        before = self.tab.history.path.read_bytes()
        with patch.object(self.tab.history, "delete", side_effect=OSError("write denied")):
            self.tab._delete_saved_spreads()
        self.error.assert_called_once()
        self.assertIn("write denied", self.error.call_args.args[1])
        self.assertEqual(("0",), self.tab.history_tree.get_children())
        self.assertEqual(before, self.tab.history.path.read_bytes())
        self.broker.placeOrder.assert_not_called()
        self.broker.cancelOrder.assert_not_called()

    def test_partial_fill_remains_visible_but_full_fill_is_removed_and_stays_removed(self):
        order_id = self.place_and_ack()
        identity = f"20:{order_id}"
        old = copy.deepcopy(self.tab.records[identity])
        self.status(order_id, "Submitted", 1, 2)
        self.pump(lambda: self.tab.order_tree.set(identity, "filled") == "1")
        self.assertEqual("2", self.tab.order_tree.set(identity, "remaining"))
        self.status(order_id, "Filled", 3, 0)
        self.pump(lambda: not self.tab.order_tree.exists(identity))
        self.assertEqual(3, self.tab.records[identity].filled)
        self.tab._show_order(old)
        self.assertFalse(self.tab.order_tree.exists(identity))
        self.assertIsNone(self.tab._selected_record())
        self.assertEqual("disabled", str(self.tab.cancel_button["state"]))

    def test_rejected_working_order_is_removed_releases_pins_and_ignores_late_quotes(self):
        order_id, _ = self.priced_order()
        identity = f"20:{order_id}"
        old = copy.deepcopy(self.tab.records[identity])
        legs = self.tab.order_legs[identity]
        self.status(order_id, "Rejected")
        self.pump(lambda: not self.tab.order_tree.exists(identity))
        self.assertEqual("Rejected", self.tab.records[identity].status)
        self.assertEqual((), self.tab.chain_panel.tracked[0])
        self.tab._show_order(old)
        self.tab.emit("order_legs", ((20, order_id), legs, ""))
        self.tab._poll()
        self.assertFalse(self.tab.order_tree.exists(identity))
        self.assertEqual((), self.tab.chain_panel.tracked[0])
        self.error.assert_called_once()

    def test_accepted_spread_is_persisted_and_loaded_as_freshly_priced_draft_only(self):
        self.build_ticket()
        self.confirm.return_value = True
        self.tab._review()
        self.pump(lambda: self.broker.placeOrder.called and not self.tab.busy)
        self.assertEqual((), self.tab.history.load())
        order_id, contract, order = self.broker.placeOrder.call_args.args
        legs = tuple(self.tab.legs)
        self.broker.openOrder(order_id, contract, order, SimpleNamespace(status="Submitted"))
        self.status(order_id, "Filled", 3, 0)
        self.pump(lambda: len(self.tab.history.load()) == 1)
        self.assertEqual(legs, self.tab.history.load()[0].legs)
        self.tab.monitored_snapshot = snapshot
        self.tab._refresh_saved_spreads()
        self.tab.history_tree.selection_set("0")
        self.tab.limit.set("999")
        self.tab._load_saved_spread()
        self.assertEqual(list(legs), self.tab.legs)
        self.assertEqual("", self.tab.limit.get())  # These strikes are not in the current quote selection.
        original = snapshot((NEAR,))
        prices = {}
        for key, price in original.prices.items():
            shifted = replace(key, strike=key.strike + 100)
            prices[shifted] = replace(price, key=shifted)
        current = MonitoredSnapshot((replace(NEAR, strikes=(200., 210., 220.)),), prices)
        self.tab.monitored_snapshot = lambda: current
        self.tab._load_saved_spread()
        self.assertEqual(Decimal(5), Decimal(self.tab.limit.get()))
        self.assertEqual("3", self.tab.quantity.get())
        self.assertEqual(1, self.broker.placeOrder.call_count)
        self.assertEqual(1, self.confirm.call_count)
        self.assertEqual(1, len(SpreadHistory(self.tab.history.path).load()))
        self.error.assert_not_called()

    def test_saving_failure_does_not_hide_or_retry_the_accepted_order(self):
        with patch.object(self.tab.history, "record", side_effect=OSError("disk unavailable")) as save:
            order_id = self.place_and_ack()
            self.assertTrue(self.tab.order_tree.exists(f"20:{order_id}"))
            self.error.assert_called_once()
            self.assertIn("Only saving the reusable spread failed", self.error.call_args.args[1])
            self.status(order_id, "Submitted", 1, 2)
            self.pump(lambda: self.tab.records[f"20:{order_id}"].filled == 1)
            save.assert_called_once()
            self.broker.placeOrder.assert_called_once()

    def test_canceled_spread_picker_keeps_resend_reachable_without_restoring_order_rows(self):
        order_id = self.place_and_ack()
        self.status(order_id, "Cancelled", 1, 0)
        self.pump(lambda: not self.tab.order_tree.exists(f"20:{order_id}"))
        self.tab.resend_button.invoke()
        self.root.update()
        picker = self.tab.canceled_picker
        self.assertTrue(picker.winfo_exists())
        frames = picker.winfo_children()
        tree = next(child for frame in frames for child in frame.winfo_children()
                    if child.winfo_class() == "Treeview")
        self.assertEqual((f"20:{order_id}",), tree.get_children())
        self.assertEqual("2", tree.set(f"20:{order_id}", "unfilled"))
        self.tab.new_price.set("1.75")
        button = next(child for frame in frames for child in frame.winfo_children()
                      if child.winfo_class() == "TButton")
        button.invoke()
        self.pump(lambda: self.broker.placeOrder.call_count == 2 and not self.tab.busy)
        self.assertEqual(2, self.broker.placeOrder.call_args.args[2].totalQuantity)
        self.assertFalse(self.tab.order_tree.exists(f"20:{order_id}"))
        self.assertEqual(2, self.confirm.call_count)
        self.error.assert_not_called()

    def test_leg_editor_enforces_five_leg_limit(self):
        self.tab.symbol.set("AAPL")
        self.tab.expiration.set("2027-01-15")
        for strike in (200, 210, 220, 230, 240):
            self.tab.strike.set(str(strike))
            self.tab._add_leg()
        self.assertEqual(5, len(self.tab.legs))
        self.error.assert_not_called()
        self.tab.strike.set("250")
        self.tab._add_leg()
        self.assertEqual(5, len(self.tab.legs))
        self.assertIn("five legs", self.error.call_args.args[1])

    def test_spread_limit_prefills_mid_with_debit_credit_and_zero_direction(self):
        source = snapshot()
        keys = [key for key in NEAR.contracts() if key.right == "C"]
        for reverse, expected, net in ((False, "5", "DEBIT"), (True, "5", "CREDIT")):
            with self.subTest(net=net):
                self.tab.monitored_snapshot = lambda: source
                self.tab.limit.set("999")
                self.tab.net.set("DEBIT" if net == "CREDIT" else "CREDIT")
                self.tab._apply_spread(spread_legs("Vertical", keys[:2], reverse))
                self.assertEqual(Decimal(expected), Decimal(self.tab.limit.get()))
                self.assertEqual(net, self.tab.net.get())
        flat = replace(source, prices={
            key: replace(price, bid=1, ask=2) for key, price in source.prices.items()
        })
        self.tab.monitored_snapshot = lambda: flat
        self.tab.limit.set("999")
        self.tab._apply_spread(spread_legs("Vertical", keys[:2]))
        self.assertEqual(Decimal(0), Decimal(self.tab.limit.get()))
        self.assertEqual("DEBIT", self.tab.net.get())
        self.broker.placeOrder.assert_not_called()
        self.confirm.assert_not_called()

    def test_template_clears_previous_limit_when_mid_is_unavailable(self):
        source = MonitoredSnapshot((NEAR,))
        self.tab.monitored_snapshot = lambda: source
        self.tab.limit.set("999")
        self.tab.net.set("CREDIT")
        keys = [key for key in NEAR.contracts() if key.right == "C"]
        self.tab._apply_spread(spread_legs("Vertical", keys[:2]))
        self.assertEqual("", self.tab.limit.get())
        self.assertIn("Mid unavailable", self.tab.mid_summary.get())
        source = snapshot()
        self.tab._apply_spread(spread_legs("Vertical", keys[:2]))
        self.assertEqual(Decimal(5), Decimal(self.tab.limit.get()))
        source = replace(source, prices={
            key: replace(price, bid=1, ask=2) for key, price in source.prices.items()
        })
        self.tab.refresh_prices()
        self.assertEqual(Decimal(0), Decimal(self.tab.limit.get()))
        self.tab._use_mid()
        self.assertEqual(Decimal(0), Decimal(self.tab.limit.get()))
        self.broker.placeOrder.assert_not_called()

    def test_applying_another_template_overwrites_manual_price_but_quote_updates_do_not(self):
        source = snapshot()
        self.tab.monitored_snapshot = lambda: source
        self.tab.limit.set("")
        keys = [key for key in NEAR.contracts() if key.right == "C"]
        self.tab._apply_spread(spread_legs("Vertical", keys[:2]))
        self.tab._apply_spread(spread_legs("Vertical", keys[1:]))
        self.assertEqual(Decimal(3), Decimal(self.tab.limit.get()))
        self.tab.limit.set("2.75")
        self.tab.net.set("CREDIT")
        self.tab.refresh_prices()
        self.assertEqual("2.75", self.tab.limit.get())
        self.assertEqual("CREDIT", self.tab.net.get())
        self.tab._apply_spread(spread_legs("Vertical", keys[:2]))
        self.tab.refresh_prices()
        self.assertEqual(Decimal(5), Decimal(self.tab.limit.get()))
        self.assertEqual("DEBIT", self.tab.net.get())
        self.broker.placeOrder.assert_not_called()

    def test_follow_mid_freezes_during_review_clears_missing_quotes_and_supports_manual_override(self):
        source = snapshot()
        self.tab.monitored_snapshot = lambda: source
        keys = [key for key in NEAR.contracts() if key.right == "C"]
        self.tab._apply_spread(spread_legs("Vertical", keys[:2]))
        self.assertTrue(self.tab.follow_mid.get())
        self.assertEqual(Decimal(5), Decimal(self.tab.limit.get()))
        source = replace(source, prices={
            key: replace(price, bid=14, ask=16) if key == keys[0] else price
            for key, price in source.prices.items()
        })
        self.tab.busy = True
        self.tab.refresh_prices()
        self.assertEqual(Decimal(5), Decimal(self.tab.limit.get()))
        self.tab.busy = False
        self.tab.refresh_prices()
        self.assertEqual(Decimal(9), Decimal(self.tab.limit.get()))
        source = replace(source, prices={
            key: replace(price, bid=None) if key == keys[0] else price
            for key, price in source.prices.items()
        })
        self.tab.refresh_prices()
        self.assertEqual("", self.tab.limit.get())
        self.tab.limit.set("7.5")
        self.tab.refresh_prices()
        self.assertEqual("7.5", self.tab.limit.get())
        self.assertFalse(self.tab.follow_mid.get())
        source = snapshot()
        self.tab._use_mid()
        self.assertTrue(self.tab.follow_mid.get())
        self.assertEqual(Decimal(5), Decimal(self.tab.limit.get()))
        self.tab.net.set("CREDIT")
        self.assertFalse(self.tab.follow_mid.get())
        source = replace(source, prices={
            key: replace(price, bid=1, ask=3) if key == keys[0] else price
            for key, price in source.prices.items()
        })
        self.tab.follow_button.invoke()
        self.assertTrue(self.tab.follow_mid.get())
        self.assertEqual("CREDIT", self.tab.net.get())
        self.assertEqual(Decimal(4), Decimal(self.tab.limit.get()))
        self.broker.placeOrder.assert_not_called()
        self.confirm.assert_not_called()
        self.error.assert_not_called()

    def test_adding_editing_and_removing_legs_replace_limit_with_recomputed_mid(self):
        source = snapshot()
        self.tab.monitored_snapshot = lambda: source
        self.tab.symbol.set("AAPL")
        self.tab.expiration.set(NEAR.expiration)
        self.tab.strike.set("100")
        self.tab._add_leg()
        self.assertEqual("", self.tab.limit.get())
        self.tab.strike.set("110")
        self.tab.action.set("SELL")
        self.tab._add_leg()
        self.assertEqual(Decimal(5), Decimal(self.tab.limit.get()))
        self.tab.limit.set("999")
        self.tab.strike.set("120")
        self.tab._add_leg()
        self.assertEqual(Decimal(2), Decimal(self.tab.limit.get()))
        self.tab.leg_tree.selection_set("2")
        self.tab._edit_leg()
        self.tab.ratio.set("2")
        self.tab._add_leg()
        self.assertEqual(Decimal(1), Decimal(self.tab.limit.get()))
        self.assertEqual("CREDIT", self.tab.net.get())
        self.tab.leg_tree.selection_set("2")
        self.tab._remove_leg()
        self.assertEqual(Decimal(5), Decimal(self.tab.limit.get()))
        self.assertEqual("DEBIT", self.tab.net.get())
        self.tab.strike.set("130")
        self.tab._add_leg()
        self.assertEqual("", self.tab.limit.get())
        self.broker.placeOrder.assert_not_called()
        self.error.assert_not_called()

    def test_custom_blank_class_uses_known_standard_chain_for_quotes_and_tracking(self):
        source = snapshot()
        explicit = replace(NEAR, trading_class="AAPL")
        source = replace(source, selections=(explicit,), prices={
            replace(key, trading_class="AAPL"): replace(price, key=replace(key, trading_class="AAPL"))
            for key, price in source.prices.items() if key.expiration == NEAR.expiration
        })
        self.tab.monitored_snapshot = lambda: source
        self.tab.chain_panel.catalog["AAPL", "USD"] = [
            OptionChain("AAPL", "USD", "AAPL", "100", (NEAR.expiration,), NEAR.strikes),
            OptionChain("AAPL", "USD", "AAPL1", "100", (NEAR.expiration,), NEAR.strikes),
        ]
        self.show_spread_ticket()
        self.tab.symbol.set("AAPL")
        self.tab.expiration.set(NEAR.expiration)
        for strike, action in ((100, "BUY"), (110, "SELL")):
            self.tab.strike.set(str(strike))
            self.tab.action.set(action)
            self.tab._add_leg()
        self.assertEqual({"AAPL"}, {leg.key.trading_class for leg in self.tab.legs})
        self.assertEqual(Decimal(5), Decimal(self.tab.limit.get()))
        self.assertEqual({replace(leg.key, exchange="SMART") for leg in self.tab.legs},
                         set(self.tab.chain_panel.tracked[0]))
        source = replace(source, prices={
            key: replace(price, bid=14, ask=16) if key.strike == 100 else price
            for key, price in source.prices.items()
        })
        self.tab.refresh_prices()
        self.assertEqual(Decimal(9), Decimal(self.tab.limit.get()))
        self.tab.trading_class.set("AAPL1")
        self.tab.strike.set("120")
        self.tab._add_leg()
        self.assertEqual("AAPL1", self.tab.legs[-1].key.trading_class)
        self.assertEqual("", self.tab.limit.get())
        self.broker.placeOrder.assert_not_called()
        self.error.assert_not_called()

    def test_confirmation_then_price_update_cancel_and_resend(self):
        order_id = self.place_and_ack()
        self.tab.new_price.set("1.5")
        self.confirm.return_value = False
        self.tab._manage("reprice")
        self.assertEqual(1, self.broker.placeOrder.call_count)
        self.confirm.return_value = True
        self.tab._manage("reprice")
        self.pump(lambda: self.broker.placeOrder.call_count == 2 and not self.tab.busy)
        sent_id, contract, modified = self.broker.placeOrder.call_args.args
        self.assertEqual(order_id, sent_id)
        self.assertEqual(1.5, modified.lmtPrice)
        self.broker.openOrder(order_id, contract, modified, SimpleNamespace(status="Submitted"))
        self.status(order_id, "Submitted", 1, 2)
        self.pump(lambda: not self.tab.records[f"20:{order_id}"].pending
                  and self.tab.records[f"20:{order_id}"].filled == 1)
        self.tab._manage("cancel")
        self.pump(lambda: self.broker.cancelOrder.called and not self.tab.busy)
        self.broker.cancelOrder.assert_called_once_with(order_id)
        self.status(order_id, "Cancelled", 1, 0)
        self.pump(lambda: self.tab.records[f"20:{order_id}"].status == "Cancelled")
        self.tab._order_selected()
        self.tab.new_price.set("1.75")
        self.tab._manage("resend")
        self.pump(lambda: self.broker.placeOrder.call_count == 3 and not self.tab.busy)
        new_id, contract, order = self.broker.placeOrder.call_args.args
        self.assertNotEqual(order_id, new_id)
        self.assertEqual(2, order.totalQuantity)
        self.assertEqual(1.75, order.lmtPrice)
        self.assertIn("unfilled quantity only", self.confirm.call_args.args[1])
        self.assertEqual(5, self.confirm.call_count)
        self.error.assert_not_called()

    def test_declining_cancel_does_not_send_cancellation(self):
        self.place_and_ack()
        self.confirm.return_value = False
        self.tab._manage("cancel")
        self.broker.cancelOrder.assert_not_called()

    def test_pending_submit_becomes_canceled_on_202_and_stays_canceled(self):
        order_id = self.place_and_ack()
        identity = f"20:{order_id}"
        self.status(order_id, "PendingSubmit")
        self.pump(lambda: self.tab.order_tree.set(identity, "status") == "PendingSubmit")
        self.tab._manage("cancel")
        self.pump(lambda: self.broker.cancelOrder.called and not self.tab.busy)
        self.assertIn("Waiting for IB acknowledgment", self.tab.status.get())
        self.broker.error(order_id, 202, "Order Canceled")
        self.pump(lambda: not self.tab.order_tree.exists(identity))
        self.assertEqual("", self.tab.records[identity].pending)
        self.assertNotIn("Cancel requested", self.tab.order_details.get())
        self.assertIn("Canceled", self.tab.status.get())
        self.assertEqual("normal", str(self.tab.resend_button["state"]))
        self.tab.new_price.set("1.75")
        self.status(order_id, "PendingSubmit")
        revision = self.broker.get_order((20, order_id)).revision
        self.pump(lambda: self.tab.records[identity].revision == revision)
        self.assertFalse(self.tab.order_tree.exists(identity))
        self.assertEqual("1.75", self.tab.new_price.get())
        self.error.assert_not_called()

    def test_cancel_ack_before_request_job_finishes_does_not_restore_pending_message(self):
        order_id = self.place_and_ack()
        self.broker.cancelOrder.side_effect = lambda value: self.broker.error(value, 202, "Order Canceled")
        self.tab._manage("cancel")
        self.pump(lambda: self.broker.cancelOrder.called and not self.tab.busy)
        self.assertFalse(self.tab.order_tree.exists(f"20:{order_id}"))
        self.assertEqual(f"Order {order_id}: Canceled.", self.tab.status.get())
        self.error.assert_not_called()

    def test_rejected_combo_shows_full_error_and_never_reverts_to_pending_submit(self):
        self.build_ticket()
        self.show_spread_ticket()
        self.confirm.return_value = True
        message = ("Missing or invalid NonGuaranteed value. REL+MKT, LMT+MKT, and REL+LMT "
                   "order of two legs can only be set as non-guaranteed.")
        self.broker.placeOrder.side_effect = lambda order_id, *args: self.broker.error(
            order_id, 10043, message
        )
        self.tab._review()
        self.pump(lambda: self.broker.placeOrder.called and not self.tab.busy
                  and any(record.status == "Rejected" for record in self.tab.records.values()))
        order_id, contract, order = self.broker.placeOrder.call_args.args
        identity = f"20:{order_id}"
        self.assertFalse(self.tab.order_tree.exists(identity))
        self.assertIn("Rejected", self.tab.status.get())
        self.assertEqual("normal", self.tab.trade_ticket.state())
        self.assertIn(message, self.tab.records[identity].note)
        self.error.assert_called_once()
        self.assertEqual((), self.tab.history.load())
        self.assertIn(message, self.error.call_args.args[1])
        self.assertIn("Route: CBOE", self.error.call_args.args[1])
        for button in (self.tab.reprice_button, self.tab.cancel_button, self.tab.resend_button):
            self.assertEqual("disabled", str(button["state"]))
        self.status(order_id, "PendingSubmit")
        self.broker.openOrder(order_id, contract, order, SimpleNamespace(status="PendingSubmit"))
        revision = self.broker.get_order((20, order_id)).revision
        self.pump(lambda: self.tab.records[identity].revision == revision)
        self.assertFalse(self.tab.order_tree.exists(identity))
        self.error.assert_called_once()
        self.broker.placeOrder.assert_called_once()

    def test_other_client_orders_are_visible_but_management_is_disabled(self):
        order_id = self.place_and_ack()
        record = self.broker.get_order((20, order_id))
        record.client_id = 99
        self.tab._show_order(record)
        self.tab.order_tree.selection_set(f"99:{order_id}")
        self.tab._order_selected()
        self.assertIn("view-only", self.tab.order_details.get())
        for button in (self.tab.reprice_button, self.tab.cancel_button, self.tab.resend_button):
            self.assertEqual("disabled", str(button["state"]))

    def test_fill_during_confirmation_blocks_stale_price_change(self):
        order_id = self.place_and_ack()
        self.tab.new_price.set("1.5")

        def filled_during_dialog(*args, **kwargs):
            self.status(order_id, "Filled", 3, 0)
            return True

        self.confirm.side_effect = filled_during_dialog
        self.tab._manage("reprice")
        self.pump(lambda: not self.tab.busy and self.error.called)
        self.assertEqual(1, self.broker.placeOrder.call_count)
        self.assertIn("changed since review", self.error.call_args.args[1])


if __name__ == "__main__":
    unittest.main()
