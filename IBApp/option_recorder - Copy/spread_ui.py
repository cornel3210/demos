from __future__ import annotations

import tkinter as tk
from tkinter import messagebox, ttk
from typing import Callable

from .core import OptionKey
from .spreads import STRATEGIES, MonitoredSnapshot, estimate_text, spread_legs, strike_text
from .trading import TradeLeg


class SpreadBuilder(tk.Toplevel):
    def __init__(self, parent, snapshot: MonitoredSnapshot,
                 apply: Callable[[tuple[TradeLeg, ...]], None]):
        super().__init__(parent)
        self.title("Spread entry - monitored contracts and prices")
        self.geometry("1000x700")
        self.minsize(800, 620)
        self.transient(parent.winfo_toplevel())
        self.snapshot = snapshot
        self.apply_legs = apply
        self._updating = False
        self.series_keys: dict[str, list[OptionKey]] = {}
        self.variables: dict[str, tk.StringVar] = {}
        self._traces: list[tuple[tk.StringVar, str]] = []
        self.boxes: dict[str, ttk.Combobox] = {}
        self.labels: dict[str, ttk.Label] = {}
        outer = ttk.Frame(self, padding=12)
        outer.pack(fill="both", expand=True)
        common = ttk.Frame(outer)
        common.pack(fill="x")
        self._field(common, "strategy", "Spread type", 0, STRATEGIES)
        self._field(common, "series", "Monitored stock / contract series", 1, (), width=65)
        self._field(common, "right", "Option type", 2, ("Call", "Put"))
        self.form = ttk.LabelFrame(outer, text="Select monitored expirations and strikes", padding=8)
        self.form.pack(fill="x", pady=8)
        for row, (name, label) in enumerate((
            ("expiry", "Expiration"), ("buy_expiry", "Buy expiration"),
            ("sell_expiry", "Sell expiration"), ("strike", "Common strike"),
            ("buy_strike", "Buy strike"), ("sell_strike", "Sell strike"),
            ("lower", "Lower strike"), ("body", "Body strike"), ("upper", "Upper strike"),
            ("butterfly_side", "Butterfly direction"),
        )):
            self._field(self.form, name, label, row, (
                "Buy wings / sell body", "Sell wings / buy body"
            ) if name == "butterfly_side" else ())
        self.description = tk.StringVar()
        ttk.Label(outer, textvariable=self.description, wraplength=760).pack(anchor="w", pady=(0, 6))
        preview = ttk.Frame(outer)
        preview.pack(fill="both", expand=True)
        columns = (
            ("action", "Action", 55), ("ratio", "Ratio", 45), ("expiry", "Expiration", 100),
            ("strike", "Strike", 65), ("right", "Type", 45), ("bid", "Bid", 65),
            ("ask", "Ask", 65), ("mid", "Mid", 65), ("mode", "Data", 95),
            ("age", "Receipt age", 85), ("status", "Status / error", 180),
        )
        self.preview = ttk.Treeview(preview, columns=[name for name, _, _ in columns],
                                    show="headings", height=4)
        for name, label, width in columns:
            self.preview.heading(name, text=label)
            self.preview.column(name, width=width, minwidth=40)
        self.preview.grid(row=0, column=0, sticky="nsew")
        scroll = ttk.Scrollbar(preview, orient="horizontal", command=self.preview.xview)
        scroll.grid(row=1, column=0, sticky="ew")
        self.preview.configure(xscrollcommand=scroll.set)
        preview.rowconfigure(0, weight=1)
        preview.columnconfigure(0, weight=1)
        self.summary = tk.StringVar()
        ttk.Label(outer, textvariable=self.summary, wraplength=760).pack(fill="x", pady=8)
        self.apply_button = ttk.Button(outer, text="Replace draft ticket legs (does NOT submit)",
                                       command=self._apply)
        self.apply_button.pack(anchor="w")
        ttk.Label(
            outer, text="Trading Direct route is separate from the monitored data source. "
            "Review the ticket and set a limit before submitting.", wraplength=760,
        ).pack(anchor="w", pady=(6, 0))
        for variable in self.variables.values():
            self._traces.append((variable, variable.trace_add("write", self._changed)))
        self.refresh(snapshot)

    def destroy(self):
        for variable, callback in self._traces:
            variable.trace_remove("write", callback)
        self._traces.clear()
        super().destroy()

    def _field(self, parent, name, label, row, values, width=28):
        self.labels[name] = ttk.Label(parent, text=label)
        self.labels[name].grid(row=row, column=0, sticky="w", padx=4, pady=3)
        variable = self.variables[name] = tk.StringVar()
        box = self.boxes[name] = ttk.Combobox(parent, textvariable=variable, values=values,
                                             state="readonly", width=width)
        box.grid(row=row, column=1, sticky="w", padx=8, pady=3)

    def _choices(self, name, values, index=0):
        self.boxes[name].configure(values=values)
        if self.variables[name].get() not in values:
            self.variables[name].set(values[index] if values else "")

    def _changed(self, *args):
        if not self._updating:
            self._rebuild()

    def refresh(self, snapshot: MonitoredSnapshot):
        changed = snapshot.selections != self.snapshot.selections or not self.series_keys
        self.snapshot = snapshot
        if changed:
            groups: dict[tuple[str, ...], list[OptionKey]] = {}
            for selection in snapshot.selections:
                identity = (selection.symbol, selection.exchange, selection.currency,
                            selection.trading_class, selection.multiplier)
                groups.setdefault(identity, []).extend(selection.contracts())
            self.series_keys = {
                f"{symbol} | {currency} | x{multiplier} | {trading_class or 'default class'} | {exchange}": keys
                for (symbol, exchange, currency, trading_class, multiplier), keys in sorted(groups.items())
            }
        self._rebuild()

    def _rebuild(self):
        self._updating = True
        try:
            self._choices("strategy", STRATEGIES)
            self._choices("series", tuple(self.series_keys))
            keys = self.series_keys.get(self.variables["series"].get(), [])
            rights = tuple(label for value, label in (("C", "Call"), ("P", "Put"))
                           if any(key.right == value for key in keys))
            self._choices("right", rights)
            right = "C" if self.variables["right"].get() == "Call" else "P"
            keys = [key for key in keys if key.right == right]
            expirations = tuple(sorted({key.expiration for key in keys}))
            for name in ("expiry", "buy_expiry", "sell_expiry"):
                self._choices(name, expirations, -1 if name == "buy_expiry" else 0)
            kind = self.variables["strategy"].get()
            visible = {
                "Vertical": {"expiry", "buy_strike", "sell_strike"},
                "Calendar": {"buy_expiry", "sell_expiry", "strike"},
                "Diagonal": {"buy_expiry", "sell_expiry", "buy_strike", "sell_strike"},
                "Butterfly": {"expiry", "lower", "body", "upper", "butterfly_side"},
            }[kind]
            for name in self.variables.keys() - {"strategy", "series", "right"}:
                for widget in (self.labels[name], self.boxes[name]):
                    widget.grid() if name in visible else widget.grid_remove()
            by_expiry = {
                expiration: sorted({key.strike for key in keys if key.expiration == expiration})
                for expiration in expirations
            }
            expiry = self.variables["expiry"].get()
            buy_expiry = self.variables["buy_expiry"].get()
            sell_expiry = self.variables["sell_expiry"].get()
            for name, expiration, index in (
                ("buy_strike", buy_expiry if kind == "Diagonal" else expiry, 0),
                ("sell_strike", sell_expiry if kind == "Diagonal" else expiry, 1),
                ("lower", expiry, 0), ("body", expiry, 1), ("upper", expiry, 2),
            ):
                values = tuple(strike_text(value) for value in by_expiry.get(expiration, []))
                self._choices(name, values, min(index, len(values) - 1))
            common = set(by_expiry.get(buy_expiry, [])) & set(by_expiry.get(sell_expiry, []))
            self._choices("strike", tuple(strike_text(value) for value in sorted(common)))
            self._choices("butterfly_side", ("Buy wings / sell body", "Sell wings / buy body"))
        finally:
            self._updating = False
        self._preview()

    def legs(self) -> tuple[TradeLeg, ...]:
        values = {name: variable.get() for name, variable in self.variables.items()}
        keys = self.series_keys.get(values["series"], [])
        if not keys:
            raise ValueError("No monitored contracts. Save stock/expiration/strike selections first.")
        right = "C" if values["right"] == "Call" else "P"

        def find(expiry, strike):
            matches = [key for key in keys if key.expiration == expiry and key.right == right
                       and strike_text(key.strike) == strike]
            if len(matches) != 1:
                raise ValueError("Select an available monitored expiration and strike for every leg.")
            return matches[0]

        kind = values["strategy"]
        if kind == "Butterfly":
            selected = [find(values["expiry"], values[name]) for name in ("lower", "body", "upper")]
        elif kind == "Calendar":
            selected = [find(values[name], values["strike"]) for name in ("buy_expiry", "sell_expiry")]
        else:
            selected = [
                find(values[f"{side}_expiry"] if kind == "Diagonal" else values["expiry"],
                     values[f"{side}_strike"])
                for side in ("buy", "sell")
            ]
        return spread_legs(kind, selected, kind == "Butterfly"
                           and values["butterfly_side"] == "Sell wings / buy body")

    def _preview(self):
        self.preview.delete(*self.preview.get_children())
        self.description.set({
            "Vertical": "Buy and sell different strikes with the same expiration and option type.",
            "Calendar": "Buy and sell the same strike and option type at different expirations.",
            "Diagonal": "Buy and sell different strikes at different expirations, with the same option type.",
            "Butterfly": "Standard symmetric butterfly: 1 lower wing, 2 body, 1 upper wing; one expiration/type.",
        }[self.variables["strategy"].get()])
        try:
            legs = self.legs()
        except ValueError as exc:
            self.summary.set(str(exc))
            self.apply_button.configure(state="disabled")
            return
        for index, leg in enumerate(legs):
            price = self.snapshot.price_for(leg.key)
            pair = price.bid_ask if price is not None else None
            self.preview.insert("", "end", iid=str(index), values=(
                leg.action, leg.ratio, leg.key.expiration, strike_text(leg.key.strike), leg.key.right,
                "" if price is None or price.bid is None else f"{price.bid:g}",
                "" if price is None or price.ask is None else f"{price.ask:g}",
                f"{(pair[0] + pair[1]) / 2:.4f}" if pair else "",
                price.data_type if price else "", price.age() if price else "unknown",
                (price.error or price.status) if price else "Awaiting monitored bid/ask",
            ))
        self.summary.set(estimate_text(legs, self.snapshot))
        self.apply_button.configure(state="normal")

    def _apply(self):
        try:
            self.apply_legs(self.legs())
        except ValueError as exc:
            messagebox.showerror("Cannot use spread", str(exc), parent=self)
