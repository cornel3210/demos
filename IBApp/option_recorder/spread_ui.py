from __future__ import annotations

import tkinter as tk
from dataclasses import replace
from tkinter import messagebox, ttk
from typing import Callable

from .core import OptionKey
from .spreads import STRATEGIES, MonitoredSnapshot, estimate_text, spread_legs, strike_text
from .trading import TradeLeg


class _SpreadForm:
    def _build_form(self, snapshot: MonitoredSnapshot,
                    apply: Callable[[tuple[TradeLeg, ...]], None], compact=False,
                    changed: Callable[[tuple[TradeLeg, ...] | None], None] | None = None, wide=False):
        self.snapshot = snapshot
        self.apply_legs = apply
        self.on_changed = changed
        self.compact = compact
        self.wide = wide
        self._updating = False
        self._last_strategy = ""
        self._last_series = ""
        self.series_keys: dict[str, list[OptionKey]] = {}
        self.catalog = ()
        self._catalog_changed = False
        self.variables: dict[str, tk.StringVar] = {}
        self._traces: list[tuple[tk.StringVar, str]] = []
        self.boxes: dict[str, ttk.Combobox] = {}
        self.labels: dict[str, ttk.Label] = {}
        outer = ttk.Frame(self, padding=4 if compact else 12)
        outer.pack(fill="both", expand=True)
        common = ttk.Frame(outer)
        common.pack(fill="x")
        self._field(common, "strategy", "Spread type", 0, STRATEGIES)
        self._field(common, "series", "Stock / series" if compact else "Monitored stock / contract series",
                    1, (), width=32 if compact else 65)
        self._field(common, "right", "Option type", 2, ("Call", "Put"))
        if wide:
            for index, name in enumerate(("strategy", "series", "right")):
                self.labels[name].grid(row=0, column=index * 2)
                self.boxes[name].grid(row=0, column=index * 2 + 1)
                self.boxes[name].configure(width=32 if name == "series" else 13)
        self.form = ttk.LabelFrame(outer, text="Select expirations and strikes", padding=3 if compact else 8)
        self.form.pack(fill="x", pady=3 if compact else 8)
        for row, (name, label) in enumerate((
            ("expiry", "Expiration"), ("buy_expiry", "Buy expiration"),
            ("sell_expiry", "Sell expiration"), ("strike", "Common strike"),
            ("buy_strike", "Buy strike"), ("sell_strike", "Sell strike"),
            ("lower", "Lower strike"), ("body", "Body strike"), ("upper", "Upper strike"),
            ("butterfly_side", "Butterfly direction"),
        )):
            self._field(self.form, name, label, row, (
                "Buy wings / sell body", "Sell wings / buy body"
            ) if name == "butterfly_side" else (),
                        width=(19 if name == "butterfly_side" else 12) if compact else 28)
        self.description = tk.StringVar()
        if not compact:
            ttk.Label(outer, textvariable=self.description, wraplength=760).pack(anchor="w", pady=(0, 6))
        preview = ttk.Frame(outer)
        preview.pack(fill="both", expand=True)
        columns = (
            ("action", "Action", 55), ("ratio", "Ratio", 45), ("expiry", "Expiration", 100),
            ("strike", "Strike", 65), ("right", "Type", 45), ("bid", "Bid", 65),
            ("ask", "Ask", 65), ("mid", "Mid", 65), ("mode", "Data", 95),
            ("age", "Quote age", 85), ("status", "Status / error", 180),
        )
        self.preview = ttk.Treeview(preview, columns=[name for name, _, _ in columns],
                                    show="headings", height=2 if compact else 4)
        for name, label, width in columns:
            self.preview.heading(name, text=label)
            self.preview.column(name, width=width, minwidth=40)
        self.preview.grid(row=0, column=0, sticky="nsew")
        scroll = ttk.Scrollbar(preview, orient="horizontal", command=self.preview.xview)
        scroll.grid(row=1, column=0, sticky="ew")
        self.preview.configure(xscrollcommand=scroll.set)
        vertical = ttk.Scrollbar(preview, command=self.preview.yview)
        vertical.grid(row=0, column=1, sticky="ns")
        self.preview.configure(yscrollcommand=vertical.set)
        preview.rowconfigure(0, weight=1)
        preview.columnconfigure(0, weight=1)
        self.summary = tk.StringVar()
        if not compact:
            ttk.Label(outer, textvariable=self.summary, wraplength=760).pack(fill="x", pady=8)
        self.apply_button = ttk.Button(outer, text="Replace draft ticket legs (does NOT submit)",
                                       command=self._apply)
        if not compact:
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
        self.labels[name].grid(row=row, column=0, sticky="w", padx=4, pady=1 if self.compact else 3)
        variable = self.variables[name] = tk.StringVar()
        box = self.boxes[name] = ttk.Combobox(parent, textvariable=variable, values=values,
                                             state="readonly", width=width)
        box.grid(row=row, column=1, sticky="w", padx=8, pady=1 if self.compact else 3)

    def _choices(self, name, values, index=0):
        self.boxes[name].configure(values=values)
        if self.variables[name].get() not in values:
            self.variables[name].set(values[index] if values and index is not None else "")

    def _changed(self, *args):
        if not self._updating:
            self._rebuild()
            if self.on_changed is not None:
                try:
                    legs = self.legs()
                except ValueError:
                    legs = None
                self.on_changed(legs)

    def refresh(self, snapshot: MonitoredSnapshot):
        changed = snapshot.selections != self.snapshot.selections or not self.series_keys or self._catalog_changed
        self._catalog_changed = False
        self.snapshot = snapshot
        if changed:
            groups: dict[tuple[str, ...], list[OptionKey]] = {}
            catalog_series = {(chain.symbol, "SMART", chain.currency,
                               chain.trading_class, chain.multiplier) for chain in self.catalog}
            for selection in snapshot.selections:
                identity = (selection.symbol, selection.exchange, selection.currency,
                            selection.trading_class, selection.multiplier)
                if not selection.trading_class and identity not in catalog_series and any(
                    (chain.symbol, chain.currency, chain.multiplier) ==
                    (selection.symbol, selection.currency, selection.multiplier)
                    and chain.trading_class == selection.symbol for chain in self.catalog
                ):
                    continue
                groups.setdefault(identity, []).extend(selection.contracts())
            for chain in self.catalog:
                identity = (chain.symbol, "SMART", chain.currency, chain.trading_class, chain.multiplier)
                if chain.expirations and chain.strikes:
                    groups.setdefault(identity, []).extend(
                        chain.selection(chain.expirations[0], (chain.strikes[0],)).contracts()
                    )
            self.series_keys = {
                f"{symbol} | {currency} | x{multiplier} | {trading_class or 'default class'} | {exchange}":
                    list(dict.fromkeys(keys))
                for (symbol, exchange, currency, trading_class, multiplier), keys in sorted(groups.items())
            }
        self._rebuild()

    def set_catalog(self, chains):
        catalog = tuple(chains)
        if catalog != self.catalog:
            self.catalog = catalog
            self._catalog_changed = True
            self.refresh(self.snapshot)

    def _chain_for(self, keys):
        return next((chain for chain in self.catalog if keys and (
            chain.symbol, chain.currency, chain.trading_class, chain.multiplier
        ) == (keys[0].symbol, keys[0].currency, keys[0].trading_class, keys[0].multiplier)), None)

    def _rebuild(self):
        self._updating = True
        try:
            self._choices("strategy", STRATEGIES)
            standard = next((index for index, keys in enumerate(self.series_keys.values())
                             if keys and keys[0].multiplier == "100" and keys[0].trading_class in (
                                 "", keys[0].symbol, keys[0].symbol.replace(" ", "").replace(".", ""),
                             )), None)
            self._choices("series", tuple(self.series_keys), standard)
            if self.variables["series"].get() != self._last_series:
                for name in ("strike", "buy_strike", "sell_strike", "lower", "body", "upper"):
                    self.variables[name].set("")
            self._last_series = self.variables["series"].get()
            keys = self.series_keys.get(self.variables["series"].get(), [])
            chain = self._chain_for(keys)
            rights = ("Call", "Put") if chain is not None else tuple(
                label for value, label in (("C", "Call"), ("P", "Put"))
                if any(key.right == value for key in keys)
            )
            self._choices("right", rights)
            right = "C" if self.variables["right"].get() == "Call" else "P"
            keys = [key for key in keys if key.right == right]
            expirations = chain.expirations if chain is not None else tuple(sorted({key.expiration for key in keys}))
            for name in ("expiry", "buy_expiry", "sell_expiry"):
                self._choices(name, expirations, -1 if name == "buy_expiry" else 0)
            kind = self.variables["strategy"].get()
            if (kind in ("Calendar", "Diagonal") and kind != self._last_strategy
                    and self.variables["buy_expiry"].get() == self.variables["sell_expiry"].get()
                    and len(expirations) > 1):
                self.variables["buy_expiry"].set(next(
                    expiry for expiry in reversed(expirations)
                    if expiry != self.variables["sell_expiry"].get()
                ))
            self._last_strategy = kind
            visible = {
                "Vertical": {"expiry", "buy_strike", "sell_strike"},
                "Calendar": {"buy_expiry", "sell_expiry", "strike"},
                "Diagonal": {"buy_expiry", "sell_expiry", "buy_strike", "sell_strike"},
                "Butterfly": {"expiry", "lower", "body", "upper", "butterfly_side"},
            }[kind]
            visible_row = 0
            for name in (name for name in self.variables if name not in ("strategy", "series", "right")):
                for widget in (self.labels[name], self.boxes[name]):
                    widget.grid() if name in visible else widget.grid_remove()
                if self.compact and name in visible:
                    row, column = divmod(visible_row, 5 if self.wide else 3)
                    span = 2 if name == "butterfly_side" and not self.wide else 1
                    self.labels[name].grid(row=row * 2, column=column, columnspan=span)
                    self.boxes[name].grid(row=row * 2 + 1, column=column, columnspan=span)
                    visible_row += 1
            by_expiry = {
                expiration: chain.strikes if chain is not None else
                    sorted({key.strike for key in keys if key.expiration == expiration})
                for expiration in expirations
            }
            expiry = self.variables["expiry"].get()
            buy_expiry = self.variables["buy_expiry"].get()
            sell_expiry = self.variables["sell_expiry"].get()
            for name, expiration in (
                ("buy_strike", buy_expiry if kind == "Diagonal" else expiry),
                ("sell_strike", sell_expiry if kind == "Diagonal" else expiry),
                ("lower", expiry), ("body", expiry), ("upper", expiry),
            ):
                values = tuple(strike_text(value) for value in by_expiry.get(expiration, []))
                self._choices(name, values, None)
            common = set(by_expiry.get(buy_expiry, [])) & set(by_expiry.get(sell_expiry, []))
            self._choices("strike", tuple(strike_text(value) for value in sorted(common)), None)
            self._choices("butterfly_side", ("Buy wings / sell body", "Sell wings / buy body"))
        finally:
            self._updating = False
        self._preview()

    def _selected_keys(self):
        values = {name: variable.get() for name, variable in self.variables.items()}
        keys = self.series_keys.get(values["series"], [])
        if not keys:
            raise ValueError("No monitored contracts. Save stock/expiration/strike selections first.")
        right = "C" if values["right"] == "Call" else "P"
        chain = self._chain_for(keys)

        def find(expiry, strike):
            if not strike:
                return None
            if chain is not None and expiry in chain.expirations:
                value = next((value for value in chain.strikes if strike_text(value) == strike), None)
                if value is not None:
                    return replace(keys[0], expiration=expiry, strike=value, right=right)
            matches = [key for key in keys if key.expiration == expiry and key.right == right
                       and strike_text(key.strike) == strike]
            if len(matches) != 1:
                return None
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
        return selected

    def quote_keys(self):
        try:
            return tuple(key for key in self._selected_keys() if key is not None)
        except ValueError:
            return ()

    def legs(self) -> tuple[TradeLeg, ...]:
        selected = self._selected_keys()
        if any(key is None for key in selected):
            raise ValueError("Select an available expiration and strike for every leg.")
        kind = self.variables["strategy"].get()
        return spread_legs(kind, selected, kind == "Butterfly"
                           and self.variables["butterfly_side"].get() == "Sell wings / buy body")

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
            try:
                keys = self._selected_keys()
            except ValueError:
                return
            butterfly = self.variables["strategy"].get() == "Butterfly"
            actions = ("BUY", "SELL", "BUY") if butterfly else ("BUY", "SELL")
            reverse = butterfly and self.variables["butterfly_side"].get() == "Sell wings / buy body"
            legs = tuple(TradeLeg(key, ("SELL" if action == "BUY" else "BUY") if reverse else action,
                                  2 if butterfly and index == 1 else 1)
                         for index, (key, action) in enumerate(zip(keys, actions)) if key is not None)
            complete = False
        else:
            complete = True
        for index, leg in enumerate(legs):
            price = self.snapshot.price_for(replace(leg.key, exchange="SMART"))
            pair = price.bid_ask if price is not None else None
            self.preview.insert("", "end", iid=str(index), values=(
                leg.action, leg.ratio, leg.key.expiration, strike_text(leg.key.strike), leg.key.right,
                "" if price is None or price.bid is None else f"{price.bid:g}",
                "" if price is None or price.ask is None else f"{price.ask:g}",
                f"{(pair[0] + pair[1]) / 2:.4f}" if pair else "",
                price.data_type if price else "", price.age() if price else "unknown",
                price.state if price else "Awaiting monitored bid/ask",
            ))
        if complete:
            self.summary.set(estimate_text(
                tuple(replace(leg, key=replace(leg.key, exchange="SMART")) for leg in legs), self.snapshot
            ))
            self.apply_button.configure(state="normal")

    def _apply(self):
        try:
            self.apply_legs(self.legs())
        except ValueError as exc:
            messagebox.showerror("Cannot use spread", str(exc), parent=self)


class SpreadEntry(_SpreadForm, ttk.Frame):
    def __init__(self, parent, snapshot: MonitoredSnapshot,
                 apply: Callable[[tuple[TradeLeg, ...]], None],
                 changed: Callable[[tuple[TradeLeg, ...] | None], None], wide=False):
        super().__init__(parent)
        self._build_form(snapshot, apply, compact=True, changed=changed, wide=wide)


class SpreadBuilder(_SpreadForm, tk.Toplevel):
    def __init__(self, parent, snapshot: MonitoredSnapshot,
                 apply: Callable[[tuple[TradeLeg, ...]], None]):
        super().__init__(parent)
        self.title("Spread entry - monitored contracts and prices")
        self.geometry("1000x700")
        self.minsize(800, 620)
        self.transient(parent.winfo_toplevel())
        self._build_form(snapshot, apply)
