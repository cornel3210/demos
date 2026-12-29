from __future__ import annotations

import tkinter as tk
from dataclasses import replace
from tkinter import messagebox, ttk
from typing import Callable

from .core import OptionKey
from .desktop_style import apply_trading_style
from .price_entry import PriceSpinbox
from .spreads import MonitoredSnapshot
from .trading import DIRECT_ROUTES, OptionTicket, price_value


class OptionOrderDialog(tk.Toplevel):
    def __init__(self, parent, key: OptionKey, action: str, account: Callable[[], str],
                 snapshot: Callable[[], MonitoredSnapshot], review: Callable[[OptionTicket], None]):
        super().__init__(parent)
        self.key, self.action, self.account = key, action, account
        self.snapshot, self.review = snapshot, review
        self.title(f"{action} option - {key.label}")
        self.transient(parent.winfo_toplevel())
        self.geometry("760x350")
        self.minsize(630, 330)
        self.quantity = tk.StringVar(value="1")
        self.limit = tk.StringVar()
        self.route = tk.StringVar(value="SMART")
        self.tif = tk.StringVar(value="DAY")
        self.quote = tk.StringVar()
        self.account_text = tk.StringVar()
        frame = ttk.Frame(self, padding=12)
        frame.pack(fill="both", expand=True)
        ttk.Label(frame, text=f"{action} {key.label}", style="Desk.Title.TLabel").pack(anchor="w")
        ttk.Label(frame, text=f"Class {key.trading_class or '(IB default)'} | "
                  f"{key.currency} | multiplier {key.multiplier}").pack(anchor="w", pady=4)
        ttk.Label(frame, textvariable=self.account_text).pack(anchor="w")
        ttk.Label(frame, textvariable=self.quote, wraplength=710).pack(fill="x", pady=12)
        inputs = ttk.Frame(frame)
        inputs.pack(fill="x")
        for column, (label, variable, choices) in enumerate((
            ("Quantity", self.quantity, ()), ("Limit / share", self.limit, ()),
            ("Route", self.route, ("SMART", *DIRECT_ROUTES)), ("TIF", self.tif, ("DAY", "GTC")),
        )):
            ttk.Label(inputs, text=label).grid(row=0, column=column, sticky="w", padx=4)
            if choices:
                widget = ttk.Combobox(inputs, textvariable=variable, values=choices, state="readonly", width=10)
            elif variable is self.limit:
                widget = self.limit_box = PriceSpinbox(inputs, textvariable=variable, width=12)
            else:
                widget = ttk.Entry(inputs, textvariable=variable, width=12)
            widget.grid(row=1, column=column, padx=4, pady=4)
        buttons = ttk.Frame(frame)
        buttons.pack(fill="x", pady=12)
        self.mid_button = ttk.Button(buttons, text="Use mid", command=self._use_mid)
        self.mid_button.pack(side="left")
        self.review_button = ttk.Button(buttons, text="Review & submit LIVE option", command=self._review)
        self.review_button.pack(side="right")
        ttk.Label(frame, text="The limit starts at the clicked bid/ask and stays editable. "
                  "Quote updates never submit or move your limit.", wraplength=710).pack(anchor="w")
        price = snapshot().price_for(key)
        pair = price.bid_ask if price is not None else None
        if pair is not None:
            self.limit.set(str(pair[0 if action == "SELL" else 1]))
        self.refresh()
        apply_trading_style(self)

    def refresh(self):
        price = self.snapshot().price_for(self.key)
        pair = price.bid_ask if price is not None else None
        self.account_text.set("LIVE account: " + (self.account() or "connect to trading first"))
        if pair is None:
            self.quote.set("Bid / ask / mid unavailable. " + (price.state if price else "Awaiting quotes."))
        else:
            self.quote.set(f"Bid {pair[0]} | Ask {pair[1]} | Mid {(pair[0] + pair[1]) / 2:.4f}\n"
                           f"{price.data_type} | {price.state} | quote age {price.age()}")
        self.mid_button.configure(state="normal" if pair is not None else "disabled")

    def _use_mid(self):
        price = self.snapshot().price_for(self.key)
        pair = price.bid_ask if price is not None else None
        if pair is not None:
            self.limit.set(str((pair[0] + pair[1]) / 2))
        self.refresh()

    def _review(self):
        try:
            ticket = OptionTicket(self.account(), replace(self.key, exchange=self.route.get()), self.action,
                                  int(self.quantity.get()), price_value(self.limit.get()),
                                  self.tif.get(), self.route.get())
            ticket.validate()
        except ValueError as exc:
            messagebox.showerror("Cannot review option", str(exc), parent=self)
            return
        self.review(ticket)
