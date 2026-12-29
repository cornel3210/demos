import tkinter as tk
import unittest
from decimal import Decimal
from tkinter import ttk
from unittest.mock import patch

from option_recorder.desktop_style import apply_trading_style, trading_style
from option_recorder.price_entry import PriceSpinbox


class PriceSpinboxTests(unittest.TestCase):
    def setUp(self):
        self.root = tk.Tk()
        self.root.withdraw()
        self.value = tk.StringVar(value="1.2345")
        self.box = PriceSpinbox(self.root, textvariable=self.value)
        self.box.pack()
        self.error = self.enterContext(patch("option_recorder.price_entry.messagebox.showerror"))

    def tearDown(self):
        self.root.destroy()

    def test_arrow_steps_preserve_decimal_precision_and_manual_input(self):
        self.box.event_generate("<<Increment>>")
        self.assertEqual("1.2445", self.value.get())
        self.box.event_generate("<<Decrement>>")
        self.assertEqual("1.2345", self.value.get())
        self.box.delete(0, "end")
        self.box.insert(0, "0.10")
        for _ in range(10):
            self.box.event_generate("<<Increment>>")
        self.assertEqual("0.20", self.value.get())
        self.error.assert_not_called()

    def test_nonnegative_limit_clamps_at_zero_and_disabled_fields_do_not_step(self):
        self.value.set("0.005")
        self.box.event_generate("<<Decrement>>")
        self.assertEqual(Decimal(0), Decimal(self.value.get()))
        self.box.configure(state="disabled")
        self.box.event_generate("<<Increment>>")
        self.assertEqual(Decimal(0), Decimal(self.value.get()))
        self.box.configure(state="readonly")
        self.box.event_generate("<<Increment>>")
        self.assertEqual(Decimal(0), Decimal(self.value.get()))
        self.error.assert_not_called()

    def test_signed_limit_steps_across_zero_and_clamps_at_maximum(self):
        signed = PriceSpinbox(self.root, textvariable=self.value, signed=True)
        signed.pack()
        self.value.set("-0.0050")
        signed.event_generate("<<Increment>>")
        self.assertEqual("0.0050", self.value.get())
        signed.event_generate("<<Decrement>>")
        self.assertEqual("-0.0050", self.value.get())
        self.value.set("1000000000")
        signed.event_generate("<<Increment>>")
        self.assertEqual("1000000000", self.value.get())
        self.value.set("-1000000000")
        signed.event_generate("<<Decrement>>")
        self.assertEqual("-1000000000", self.value.get())
        self.error.assert_not_called()

    def test_missing_and_invalid_limits_report_errors_without_inventing_a_price(self):
        for value in ("", "not a price", "NaN", "-0.01"):
            with self.subTest(value=value):
                self.value.set(value)
                self.box.event_generate("<<Increment>>")
                self.assertEqual(value, self.value.get())
        self.assertEqual(4, self.error.call_count)
        self.assertIn("Enter a valid price", self.error.call_args.args[1])

    def test_price_arrows_keep_white_input_and_black_text_in_dark_theme(self):
        trading_style(self.root)
        apply_trading_style(self.box)
        style = ttk.Style(self.root)
        self.assertEqual("Desk.TSpinbox", self.box.cget("style"))
        self.assertEqual("#ffffff", style.lookup("Desk.TSpinbox", "fieldbackground"))
        self.assertEqual("#000000", style.lookup("Desk.TSpinbox", "foreground"))


if __name__ == "__main__":
    unittest.main()
