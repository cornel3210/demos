import gc
import tkinter as tk
import unittest
from dataclasses import replace
from unittest.mock import Mock, patch

from option_recorder.core import Selection
from option_recorder.chain import OptionChain
from option_recorder.spread_ui import SpreadBuilder
from option_recorder.spreads import MonitoredSnapshot
from test_spreads import FAR, NEAR, snapshot


class SpreadFormTests(unittest.TestCase):
    def setUp(self):
        self.root = tk.Tk()
        self.root.withdraw()
        self.applied = Mock()
        self.builder = SpreadBuilder(self.root, snapshot(), self.applied)
        errors = patch("option_recorder.spread_ui.messagebox.showerror")
        self.error = errors.start()
        self.addCleanup(errors.stop)

    def tearDown(self):
        self.root.destroy()
        self.builder = None
        gc.collect()

    def choose(self, **values):
        for name, value in values.items():
            self.builder.variables[name].set(value)

    def test_vertical_uses_monitored_strikes_and_previews_prices_before_applying(self):
        self.assertEqual(("100", "110", "120"), self.builder.boxes["buy_strike"].cget("values"))
        self.assertFalse(self.builder.preview.get_children())
        self.builder.refresh(snapshot())
        self.assertFalse(self.builder.preview.get_children())
        self.choose(buy_strike="100")
        self.assertEqual(("0",), self.builder.preview.get_children())
        self.assertEqual("100", self.builder.preview.set("0", "strike"))
        self.assertEqual("disabled", str(self.builder.apply_button["state"]))
        self.choose(sell_strike="110")
        self.assertEqual(2, len(self.builder.preview.get_children()))
        self.assertEqual("10", self.builder.preview.set("0", "bid"))
        self.assertEqual("12", self.builder.preview.set("0", "ask"))
        self.assertEqual("11.0000", self.builder.preview.set("0", "mid"))
        self.assertIn("5.0000 DEBIT", self.builder.summary.get())
        self.applied.assert_not_called()
        self.builder._apply()
        self.applied.assert_called_once()
        self.assertEqual([100, 110], [leg.key.strike for leg in self.applied.call_args.args[0]])

    def test_calendar_diagonal_and_butterfly_have_specific_shapes_for_puts(self):
        self.choose(right="Put", strategy="Calendar", strike="100")
        self.assertEqual("2027-02-19", self.builder.variables["buy_expiry"].get())
        self.assertEqual("2027-01-15", self.builder.variables["sell_expiry"].get())
        self.assertEqual({100}, {leg.key.strike for leg in self.builder.legs()})
        self.assertTrue(all(leg.key.right == "P" for leg in self.builder.legs()))
        self.choose(strategy="Diagonal", buy_strike="100", sell_strike="110")
        self.assertEqual(2, len({leg.key.strike for leg in self.builder.legs()}))
        self.assertEqual(2, len({leg.key.expiration for leg in self.builder.legs()}))
        self.choose(strategy="Butterfly", lower="100", body="110", upper="120")
        self.assertEqual([1, 2, 1], [leg.ratio for leg in self.builder.legs()])
        self.choose(butterfly_side="Sell wings / buy body")
        self.assertEqual(["SELL", "BUY", "SELL"], [leg.action for leg in self.builder.legs()])

    def test_catalog_offers_unsubscribed_expirations_and_strikes_without_inventing_prices(self):
        chain = OptionChain("AAPL", "USD", "AAPL", "100",
                            (NEAR.expiration, FAR.expiration, "2027-03-19"), (100., 110., 130.))
        self.builder.refresh(snapshot((NEAR,)))
        self.builder.set_catalog((chain,))
        self.choose(strategy="Diagonal", buy_expiry="2027-03-19", sell_expiry=NEAR.expiration,
                    buy_strike="130")
        self.assertEqual(chain.expirations, self.builder.boxes["buy_expiry"].cget("values"))
        self.assertEqual(("100", "110", "130"), self.builder.boxes["buy_strike"].cget("values"))
        self.assertEqual([("2027-03-19", 130.)],
                         [(key.expiration, key.strike) for key in self.builder.quote_keys()])
        self.assertEqual("", self.builder.preview.set("0", "bid"))
        self.assertEqual("disabled", str(self.builder.apply_button["state"]))
        self.choose(sell_strike="100")
        self.assertEqual({"2027-03-19", NEAR.expiration},
                         {leg.key.expiration for leg in self.builder.legs()})
        self.assertIn("Mid unavailable", self.builder.summary.get())
        self.applied.assert_not_called()

    def test_catalog_preserves_explicit_adjusted_monitored_series(self):
        adjusted = replace(NEAR, trading_class="AAPL1")
        self.builder.refresh(snapshot((adjusted,)))
        adjusted_label = next(iter(self.builder.series_keys))
        self.choose(series=adjusted_label)
        self.builder.set_catalog((OptionChain("AAPL", "USD", "AAPL", "100",
                                              (NEAR.expiration, FAR.expiration), (100., 110., 120.)),))
        self.assertEqual(adjusted_label, self.builder.variables["series"].get())
        self.choose(buy_strike="100", sell_strike="110")
        self.assertTrue(all(leg.key.trading_class == "AAPL1" for leg in self.builder.legs()))

    def test_calendar_only_offers_strikes_present_at_both_selected_expirations(self):
        self.builder.refresh(snapshot((NEAR, replace(FAR, strikes=(110.,)))))
        self.choose(strategy="Calendar", strike="110")
        self.assertEqual(("110",), self.builder.boxes["strike"].cget("values"))
        self.assertEqual({110}, {leg.key.strike for leg in self.builder.legs()})
        self.choose(buy_expiry=NEAR.expiration)
        self.assertEqual("disabled", str(self.builder.apply_button["state"]))
        self.assertIn("different expirations", self.builder.summary.get())

    def test_new_quotes_refresh_preview_and_removed_contracts_invalidate_choices(self):
        self.choose(buy_strike="100", sell_strike="110")
        changed = snapshot()
        prices = {key: replace(price, bid=20, ask=22) for key, price in changed.prices.items()}
        self.builder.refresh(replace(changed, prices=prices))
        self.assertEqual("20", self.builder.preview.set("0", "bid"))
        self.builder.refresh(MonitoredSnapshot())
        self.assertFalse(self.builder.preview.get_children())
        self.assertEqual("disabled", str(self.builder.apply_button["state"]))
        self.assertIn("No monitored contracts", self.builder.summary.get())

    def test_independent_monitored_call_put_checks_limit_the_dropdowns(self):
        call = Selection("AAPL", NEAR.expiration, (100.,), ("C",))
        put = Selection("AAPL", NEAR.expiration, (110., 120.), ("P",))
        self.builder.refresh(snapshot((call, put)))
        self.choose(right="Call")
        self.assertEqual(("100",), self.builder.boxes["buy_strike"].cget("values"))
        self.assertEqual("disabled", str(self.builder.apply_button["state"]))
        self.choose(right="Put", buy_strike="110", sell_strike="120")
        self.assertEqual(("110", "120"), self.builder.boxes["buy_strike"].cget("values"))
        self.assertEqual("normal", str(self.builder.apply_button["state"]))

    def test_all_forms_keep_the_apply_button_visible_at_minimum_size(self):
        self.root.deiconify()
        self.builder.geometry("800x620")
        for strategy in ("Vertical", "Calendar", "Diagonal", "Butterfly"):
            self.choose(strategy=strategy)
            self.root.update()
            with self.subTest(strategy=strategy):
                button = self.builder.apply_button
                self.assertTrue(button.winfo_viewable())
                self.assertLessEqual(button.winfo_rootx() + button.winfo_width(),
                                     self.builder.winfo_rootx() + self.builder.winfo_width())
                self.assertLessEqual(button.winfo_rooty() + button.winfo_height(),
                                     self.builder.winfo_rooty() + self.builder.winfo_height())

    def test_strike_choices_preserve_precision_instead_of_rounding_distinct_contracts(self):
        selection = replace(NEAR, strikes=(100.00001, 100.00002))
        self.builder.refresh(MonitoredSnapshot((selection,)))
        self.assertEqual(("100.00001", "100.00002"), self.builder.boxes["buy_strike"].cget("values"))
        self.choose(buy_strike="100.00001", sell_strike="100.00002")
        self.assertEqual([100.00001, 100.00002], [leg.key.strike for leg in self.builder.legs()])
        self.assertIn("Mid unavailable", self.builder.summary.get())
        self.assertEqual("normal", str(self.builder.apply_button["state"]))

    def test_standard_100_share_class_is_preferred_without_overriding_explicit_adjusted_choices(self):
        regular = replace(NEAR, trading_class="AAPL")
        mini = replace(regular, multiplier="10")
        adjusted = replace(regular, trading_class="AAPL1")
        source = MonitoredSnapshot((mini, adjusted, regular))
        self.builder.refresh(source)
        self.assertIn("x100 | AAPL |", self.builder.variables["series"].get())
        self.assertEqual("", self.builder.variables["buy_strike"].get())
        self.assertEqual("", self.builder.variables["sell_strike"].get())
        mini_label = next(label for label in self.builder.series_keys if "x10 |" in label)
        self.choose(series=mini_label)
        self.builder.refresh(source)
        self.assertEqual(mini_label, self.builder.variables["series"].get())
        unusual = SpreadBuilder(self.root, MonitoredSnapshot((mini, adjusted)), self.applied)
        try:
            self.assertEqual("", unusual.variables["series"].get())
            self.assertFalse(unusual.preview.get_children())
        finally:
            unusual.destroy()


if __name__ == "__main__":
    unittest.main()
