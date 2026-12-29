from __future__ import annotations

import queue
import tkinter as tk
from dataclasses import replace
from tkinter import messagebox, ttk
from typing import Callable

from .chain import ChainSession, OptionChain, nearby_strikes, selections_for_keys
from .core import OptionKey, Selection, Settings, selection_identity, utc_now
from .desktop_style import apply_trading_style
from .spreads import MonitoredSnapshot, PriceBook, strike_text
from .subscription_budget import SubscriptionBudget


class ChainPanel(ttk.LabelFrame):
    def __init__(self, parent, settings: Callable[[], Settings], budget: SubscriptionBudget,
                 excluded_clients: Callable[[], tuple[int, ...]]):
        super().__init__(parent, text="Option chain - independent quotes (not recorded)", padding=5)
        self.read_settings, self.budget, self.excluded_clients = settings, budget, excluded_clients
        self.events: queue.Queue = queue.Queue()
        self.session: ChainSession | None = None
        self.book = PriceBook()
        self.known: dict[tuple[str, ...], Selection] = {}
        self.tracked = (), ()
        self.retention = 0, 199
        self.chains: dict[str, OptionChain] = {}
        self.catalog: dict[tuple[str, str], list[OptionChain]] = {}
        self.views: dict[tuple[str, str], tuple[str, str]] = {}
        self.configurations: dict[tuple[str, ...], tuple[str, int, tuple[float, ...]]] = {}
        self.references = {}
        self.reference_errors = {}
        self.stock_states = {}
        self.on_trade: Callable[[OptionKey, str], None] | None = None
        self.option_rows: dict[OptionKey, dict] = {}
        self.display_stock: tuple[str, str] | None = None
        self._syncing_scroll = False
        self.active: Selection | None = None
        self.generation = 0
        self.busy = False
        self.closing = False
        self.symbol = tk.StringVar()
        self.currency = tk.StringVar(value="USD")
        self.client = tk.StringVar(value="21")
        self.series = tk.StringVar()
        self.expiration = tk.StringVar()
        self.minimum, self.maximum = tk.StringVar(), tk.StringVar()
        self.chain_mode = tk.StringVar(value="Automatic")
        self.wings = tk.StringVar(value="10")
        self.status = tk.StringVar(value="Load a stock, choose expiration, then select strikes. Calls + puts use 2 lines/strike.")
        stock = ttk.Frame(self)
        stock.pack(fill="x")
        for column, (text, variable, width) in enumerate((
            ("Stock", self.symbol, 8), ("CCY", self.currency, 4), ("Quote client", self.client, 5),
        )):
            ttk.Label(stock, text=text).grid(row=0, column=column * 2, padx=2)
            entry = ttk.Entry(stock, textvariable=variable, width=width)
            entry.grid(row=0, column=column * 2 + 1, padx=2)
            if column == 0:
                self.symbol_entry = entry
        self.load_button = ttk.Button(stock, text="Load chain", command=self._load)
        self.load_button.grid(row=0, column=6, padx=3)
        ttk.Label(stock, text="Series").grid(row=0, column=7, padx=(8, 2))
        self.series_box = ttk.Combobox(stock, textvariable=self.series, state="readonly", width=27)
        self.series_box.grid(row=0, column=8, sticky="ew", padx=3)
        stock.columnconfigure(8, weight=1)
        self.series_box.bind("<<ComboboxSelected>>", lambda event: self._choose_series())
        self.stop_button = ttk.Button(stock, text="Stop quotes", command=self.stop)
        self.stop_button.grid(row=0, column=9, padx=3)
        selectors = ttk.Frame(self)
        selectors.pack(fill="x", pady=4)
        self.expiry_tabs = ttk.Notebook(selectors)
        self.expiry_tabs.pack(side="left", fill="x", expand=True)
        self.expiry_pages: dict[str, ttk.Frame] = {}
        self.expiry_tabs.bind("<<NotebookTabChanged>>", self._expiry_selected)
        self.expiry_box = ttk.Combobox(selectors, textvariable=self.expiration, state="readonly", width=13)
        self.expiry_box.pack(side="left", padx=4)
        self.expiry_box.bind("<<ComboboxSelected>>", lambda event: self._change_expiry())
        self.configure_button = ttk.Button(selectors, text="Configure chain", command=self._open_configuration)
        self.configure_button.pack(side="left")
        self.picker = tk.Toplevel(self)
        self.picker.withdraw()
        self.picker.title("Configure option chain")
        self.picker.geometry("470x500")
        self.picker.transient(self.winfo_toplevel())
        self.picker.protocol("WM_DELETE_WINDOW", self.picker.withdraw)
        setup = ttk.Frame(self.picker, padding=10)
        setup.pack(fill="x")
        ttk.Label(setup, text="Strike selection for this stock / contract series").pack(anchor="w")
        mode = ttk.Combobox(setup, textvariable=self.chain_mode, state="readonly",
                            values=("Automatic", "Manual"), width=16)
        mode.pack(side="left", pady=8)
        ttk.Label(setup, text="Strikes each side of ATM:").pack(side="left", padx=5)
        ttk.Entry(setup, textvariable=self.wings, width=5).pack(side="left")
        ranges = ttk.Frame(self.picker, padding=8)
        ranges.pack(fill="x")
        ttk.Label(ranges, text="Strikes from").pack(side="left")
        ttk.Entry(ranges, textvariable=self.minimum, width=8).pack(side="left", padx=3)
        ttk.Label(ranges, text="to").pack(side="left")
        ttk.Entry(ranges, textvariable=self.maximum, width=8).pack(side="left", padx=3)
        ttk.Button(ranges, text="Select range", command=self._range).pack(side="left")
        ttk.Button(ranges, text="Clear", command=self._clear).pack(side="left", padx=3)
        strike_choices = ttk.Frame(self.picker, padding=8)
        strike_choices.pack(fill="both", expand=True)
        self.strikes = tk.Listbox(strike_choices, selectmode="extended", exportselection=False, height=10)
        self.strikes.pack(side="left", fill="both", expand=True)
        scroll = ttk.Scrollbar(strike_choices, command=self.strikes.yview)
        scroll.pack(side="right", fill="y")
        self.strikes.configure(yscrollcommand=scroll.set)
        self.strikes.bind("<<ListboxSelect>>", lambda event: self.chain_mode.set("Manual"))
        ttk.Label(self.picker, text="Automatic: nearest listed strike plus the configured count on either side.\n"
                  "Manual: Ctrl/Shift-select strikes or select an inclusive range.", padding=8).pack(fill="x")
        ttk.Button(self.picker, text="Apply chain configuration", command=self._apply_configuration).pack(pady=8)
        quotes = ttk.Frame(self)
        quotes.pack(fill="both", expand=True, pady=4)
        columns = (
            ("strike", "Strike", 65), ("cbid", "Call bid", 65), ("cask", "Call ask", 65),
            ("cmid", "Call mid", 65), ("pbid", "Put bid", 65), ("pask", "Put ask", 65),
            ("pmid", "Put mid", 65), ("age", "C/P age", 90), ("data", "Data source", 110),
            ("status", "C/P status", 220),
            ("cdelta", "Delta", 65), ("cgamma", "Gamma", 65), ("civ", "IV %", 65),
            ("pdelta", "Delta", 65), ("pgamma", "Gamma", 65), ("piv", "IV %", 65),
        )
        for column, title in enumerate(("CALLS", "STRIKE", "PUTS")):
            ttk.Label(quotes, text=title, anchor="center", style="Desk.Title.TLabel").grid(
                row=0, column=column, sticky="ew")
        self.table = ttk.Treeview(quotes, columns=[key for key, _, _ in columns], show="headings", height=7,
                                  displaycolumns=("cbid", "cask", "cmid", "cdelta", "cgamma", "civ"))
        for name, label, width in columns:
            self.table.heading(name, text=label)
            self.table.column(name, width=width, minwidth=35, anchor="e")
        self.table.grid(row=1, column=0, sticky="nsew")
        self.strike_table = ttk.Treeview(quotes, columns=("strike",), show="headings", height=7,
                                         style="Desk.Strikes.Treeview", selectmode="browse")
        self.strike_table.heading("strike", text="Strike")
        self.strike_table.column("strike", width=75, minwidth=65, stretch=False, anchor="center")
        self.strike_table.grid(row=1, column=1, sticky="nsew", padx=2)
        put_columns = ("pbid", "pask", "pmid", "pdelta", "pgamma", "piv")
        self.put_table = ttk.Treeview(quotes, columns=put_columns, show="headings", height=7,
                                      style="Desk.Puts.Treeview")
        for name in put_columns:
            self.put_table.heading(name, text=dict((key, label) for key, label, _ in columns)[name])
            self.put_table.column(name, width=65, minwidth=35, anchor="e")
        self.put_table.grid(row=1, column=2, sticky="nsew")
        self.vertical = ttk.Scrollbar(quotes, command=self._yview)
        self.vertical.grid(row=1, column=3, sticky="ns")
        horizontal = ttk.Scrollbar(quotes, orient="horizontal", command=self.table.xview)
        horizontal.grid(row=2, column=0, sticky="ew")
        right_scroll = ttk.Scrollbar(quotes, orient="horizontal", command=self.put_table.xview)
        right_scroll.grid(row=2, column=2, sticky="ew")
        self.table.configure(xscrollcommand=horizontal.set)
        self.put_table.configure(xscrollcommand=right_scroll.set)
        for table in (self.table, self.strike_table, self.put_table):
            table.configure(yscrollcommand=lambda first, last, table=table: self._sync_scroll(table, first, last))
            table.bind("<MouseWheel>", self._wheel)
            table.bind("<<TreeviewSelect>>", lambda event, table=table: self._quote_selected(table))
        for table in (self.table, self.put_table):
            table.bind("<ButtonRelease-1>", self._price_clicked)
        self.table.tag_configure("alternate", background="#1a1e27")
        self.put_table.tag_configure("alternate", background="#20203c")
        self.strike_table.tag_configure("alternate", background="#3b537b")
        quotes.rowconfigure(1, weight=1)
        quotes.columnconfigure(0, weight=1, uniform="sides")
        quotes.columnconfigure(2, weight=1, uniform="sides")
        self.quote_details = tk.StringVar(value="Select a row for quote source, age and status.")
        ttk.Label(self, textvariable=self.quote_details, wraplength=1100).pack(fill="x")
        ttk.Label(self, textvariable=self.status, wraplength=1100).pack(fill="x")

    def _yview(self, *args):
        for table in (self.table, self.strike_table, self.put_table):
            table.yview(*args)

    def _wheel(self, event):
        self._yview("scroll", -int(event.delta / 120), "units")
        return "break"

    def _sync_scroll(self, source, first, last):
        self.vertical.set(first, last)
        if self._syncing_scroll:
            return
        self._syncing_scroll = True
        try:
            for table in (self.table, self.strike_table, self.put_table):
                if table is not source and abs(table.yview()[0] - float(first)) > .0001:
                    table.yview_moveto(first)
        finally:
            self._syncing_scroll = False

    def _quote_selected(self, table):
        selected = table.selection()
        if selected and self.table.exists(selected[0]):
            row = selected[0]
            self.quote_details.set(f"Strike {row} | Age C/P: {self.table.set(row, 'age')} | "
                                   f"{self.table.set(row, 'data')} | {self.table.set(row, 'status')}")

    def _price_clicked(self, event):
        table = event.widget
        if self.busy or self.active is None or self.on_trade is None:
            return
        if table.identify_region(event.x, event.y) != "cell":
            return
        row, column = table.identify_row(event.y), table.identify_column(event.x)
        if not row or not column:
            return
        columns = table["displaycolumns"]
        if columns == ("#all",):
            columns = table["columns"]
        name = columns[int(column[1:]) - 1]
        if name not in ("cbid", "cask", "pbid", "pask"):
            return
        right = "C" if name.startswith("c") else "P"
        key = next((key for key in self.active.contracts()
                    if strike_text(key.strike) == row and key.right == right), None)
        if key is not None:
            self.on_trade(key, "SELL" if name.endswith("bid") else "BUY")

    def _open_configuration(self):
        if not self.chains or self.busy:
            messagebox.showerror("Configure chain", "Load a stock's chain first.", parent=self)
            return
        self.picker.title("Configure chain - " + self.series.get())
        self.picker.deiconify()
        self.picker.lift()
        apply_trading_style(self.picker)

    def _config_key(self, chain):
        return chain.symbol, chain.currency, chain.trading_class, chain.multiplier

    def _apply_configuration(self):
        try:
            chain = self.chains[self.series.get()]
            count = int(self.wings.get())
            if not 0 <= count <= 2000:
                raise ValueError("Choose 0-2000 strikes on each side.")
            values = tuple(float(self.strikes.get(index)) for index in self.strikes.curselection())
            if self.chain_mode.get() == "Automatic":
                reference = self.references.get((chain.symbol, chain.currency))
                if reference is None or reference.reference is None:
                    raise ValueError("No stock reference price. Reload quotes or select strikes manually.")
                values = nearby_strikes(chain.strikes, reference.reference[0], count)
            elif not values:
                raise ValueError("Select at least one strike for manual mode.")
            self.configurations[self._config_key(chain)] = self.chain_mode.get(), count, values
            self._choose_expiry()
            self.picker.withdraw()
        except (ValueError, KeyError) as exc:
            messagebox.showerror("Configure chain", str(exc), parent=self)

    def _expiry_selected(self, event=None):
        selected = self.expiry_tabs.select()
        expiration = next((value for value, page in self.expiry_pages.items() if str(page) == selected), None)
        if expiration is not None and expiration != self.expiration.get():
            self.expiration.set(expiration)
            self._change_expiry()

    def _change_expiry(self):
        self._save_view()
        if self.session is not None and self.session.thread.is_alive():
            self._load()
        else:
            self._choose_expiry()

    def _save_view(self):
        if self.display_stock is not None and self.series.get():
            self.views[self.display_stock] = self.series.get(), self.expiration.get()

    def show_stock(self, symbol, currency):
        self._save_view()
        self.symbol.set(symbol)
        self.currency.set(currency)
        self._load()

    def emit(self, kind, payload):
        self.events.put((kind, payload))

    def _load(self):
        self.poll()
        if self.closing:
            return
        try:
            settings = self.read_settings()
            client = int(self.client.get())
            if client <= 0 or client in (
                settings.client_id, self.budget.recorder_client_id, *self.excluded_clients()
            ):
                raise ValueError("Quote client ID must be positive and distinct from recorder/trading IDs.")
            if not self.symbol.get().strip():
                raise ValueError("Enter a stock symbol.")
            if self.session is not None and self.session.thread.is_alive() and self.session.stop_event.is_set():
                raise ValueError("Wait for the quote connection to stop before loading again.")
            if self.session is None or not self.session.thread.is_alive():
                self.session = ChainSession(replace(settings, client_id=client, selections=[]),
                                            self.budget, self.emit)
                self.session.start()
                self.session.track(*self.tracked)
            elif (self.session.settings.client_id, self.session.settings.host, self.session.settings.port) != (
                client, settings.host, settings.port
            ):
                raise ValueError("Stop chain quotes before changing their connection/client ID.")
            self._save_view()
            self.picker.withdraw()
            self.display_stock = self.symbol.get().strip().upper(), self.currency.get().strip().upper()
            self.generation += 1
            self.busy = True
            self.active = None
            self.chains.clear()
            self.series.set("")
            self.expiration.set("")
            self.series_box.configure(values=())
            self.expiry_box.configure(values=())
            for page in self.expiry_pages.values():
                page.destroy()
            self.expiry_pages.clear()
            self.strikes.configure(state="normal")
            self.strikes.delete(0, "end")
            self._render()
            self.load_button.configure(state="disabled")
            self.strikes.configure(state="disabled")
            self.series_box.configure(state="disabled")
            self.expiry_box.configure(state="disabled")
            self.status.set("Loading actual option-chain definitions from IB...")
            self.session.load(self.generation, self.symbol.get().strip().upper(), self.currency.get().strip().upper())
        except ValueError as exc:
            messagebox.showerror("Option chain", str(exc), parent=self)

    def _choose_series(self, expiration=None):
        chain = self.chains.get(self.series.get())
        if chain is None:
            return
        self.expiry_box.configure(values=chain.expirations)
        self.expiration.set(expiration if expiration in chain.expirations else chain.expirations[0])
        for page in self.expiry_pages.values():
            page.destroy()
        self.expiry_pages.clear()
        for value in chain.expirations[:6]:
            page = ttk.Frame(self.expiry_tabs, style="Desk.TFrame")
            self.expiry_pages[value] = page
            self.expiry_tabs.add(page, text=value)
        self._choose_expiry()

    def _choose_expiry(self):
        chain = self.chains.get(self.series.get())
        if chain is None:
            return
        self.snapshot()
        self.active = None
        self.strikes.delete(0, "end")
        for value in chain.strikes:
            self.strikes.insert("end", strike_text(value))
        mode, count, manual = self.configurations.get(self._config_key(chain), ("Automatic", 10, ()))
        self.chain_mode.set(mode)
        self.wings.set(str(count))
        stock = chain.symbol, chain.currency
        reference = self.references.get(stock)
        existing = self.known.get(selection_identity(chain.selection(self.expiration.get(), ())))
        if mode == "Automatic" and reference is not None and stock not in self.reference_errors:
            values = nearby_strikes(chain.strikes, reference.reference[0], count)
        elif mode == "Manual":
            values = manual
        else:
            values = existing.strikes if existing is not None and stock not in self.reference_errors else ()
        for index, value in enumerate(chain.strikes):
            if value in values:
                self.strikes.selection_set(index)
        page = self.expiry_pages.get(self.expiration.get())
        if page is None:
            if len(self.expiry_pages) >= 6:
                self.expiry_pages.pop(next(reversed(self.expiry_pages))).destroy()
            page = ttk.Frame(self.expiry_tabs, style="Desk.TFrame")
            self.expiry_pages[self.expiration.get()] = page
            self.expiry_tabs.add(page, text=self.expiration.get())
        if page is not None and self.expiry_tabs.select() != str(page):
            self.expiry_tabs.select(page)
        self._save_view()
        self._watch_selected()
        if not values and stock in self.reference_errors:
            self.status.set(self.reference_errors[stock] + " Use Configure chain for manual selection.")

    def _range(self):
        try:
            minimum, maximum = float(self.minimum.get()), float(self.maximum.get())
            if not 0 < minimum <= maximum < 1e100:
                raise ValueError("Enter a positive, finite inclusive strike range.")
            self.strikes.selection_clear(0, "end")
            self.chain_mode.set("Manual")
            for index in range(self.strikes.size()):
                if minimum <= float(self.strikes.get(index)) <= maximum:
                    self.strikes.selection_set(index)
        except ValueError as exc:
            messagebox.showerror("Strike range", str(exc), parent=self)

    def _clear(self):
        self.strikes.selection_clear(0, "end")
        self.chain_mode.set("Manual")
        self._watch_selected()

    def _watch_selected(self):
        if self.busy or self.closing:
            return
        chain = self.chains.get(self.series.get())
        if chain is None or self.expiration.get() not in chain.expirations:
            return
        values = tuple(float(self.strikes.get(index)) for index in self.strikes.curselection())
        if values:
            self.active = chain.selection(self.expiration.get(), values)
            self.known[selection_identity(self.active)] = self.active
        else:
            if self.active is not None:
                self.known.pop(selection_identity(self.active), None)
            self.active = None
        self.book.retain(self._all_selections())
        if self.session is not None and self.session.thread.is_alive():
            self.session.watch([self.active] if self.active is not None else [])
        self.refresh_quotes()

    def snapshot(self) -> MonitoredSnapshot:
        self._stock_snapshot()
        connected = False
        active = set()
        selections = self._all_selections()
        if self.session is not None and self.session.thread.is_alive() and not self.session.stop_event.is_set():
            quotes, connected = self.session.snapshot()
            now = utc_now()
            self._remember([quote.row(now, connected) for quote in quotes])
            active = {quote.key for quote in quotes}
        source = self.book.snapshot(selections, connected)
        return replace(source, prices={
            key: replace(price, cached=True, latest_status=(
                price.latest_status if price.cached else
                "Previous chain page/selection" if connected else "Chain stopped/disconnected"
            )) if price.bid_ask is not None and (not connected or key not in active) else price
            for key, price in source.prices.items()
        })

    def _stock_snapshot(self):
        if self.session is None or not hasattr(self.session, "stock_snapshot"):
            return
        if hasattr(self.session, "stock_snapshots"):
            results = self.session.stock_snapshots()
        else:
            result = self.session.stock_snapshot()
            results = (result,) if result is not None else ()
        live = {(result[0], result[1]) for result in results}
        for stock in self.stock_states.keys() - live:
            self.stock_states[stock] = "Cached / paused / stopped"
        for symbol, currency, quote, connected, error in results:
            stock = symbol, currency
            streaming = connected and quote is not None and quote.reference is not None
            self.stock_states[stock] = error or (
                "Streaming" if streaming else "Awaiting streaming quote (cached reference)" if connected
                else "Cached / paused / stopped"
            )
            if quote is not None and quote.reference is not None and not error:
                self.references[stock] = quote
                self.reference_errors.pop(stock, None)
            elif error:
                self.reference_errors[stock] = error

    def set_tracked(self, active_keys, saved_keys, allow_start=False):
        tracked = tuple(dict.fromkeys(active_keys)), tuple(dict.fromkeys(saved_keys))
        changed = tracked != self.tracked
        self.tracked = tracked
        if self.session is None and allow_start and any(tracked) and not self.closing:
            try:
                settings = self.read_settings()
                client = int(self.client.get())
                if client <= 0 or client in (
                    settings.client_id, self.budget.recorder_client_id, *self.excluded_clients()
                ):
                    raise ValueError("Quotes require a distinct positive API client ID.")
                self.session = ChainSession(replace(settings, client_id=client, selections=[]),
                                            self.budget, self.emit)
                self.session.start()
                changed = True
            except ValueError as exc:
                self.status.set(f"Cannot start order/spread quotes: {exc}")
                return
        self.book.retain(self._all_selections())
        if changed and self.session is not None and self.session.thread.is_alive():
            self.session.track(*tracked)

    def _all_selections(self):
        cached = self.session.cached_selections() if self.session is not None and hasattr(
            self.session, "cached_selections"
        ) else ()
        return [*self.known.values(), *selections_for_keys([*self.tracked[0], *self.tracked[1]]), *cached]

    def _remember(self, rows):
        selections = self._all_selections()
        self.book.update(rows, selections)
        allowed = {key for selection in selections for key in selection.contracts()}
        self.option_rows = {key: row for key, row in self.option_rows.items() if key in allowed}
        for row in rows:
            key = OptionKey(*(row[name] for name in (
                "symbol", "expiration", "strike", "right", "exchange", "currency", "trading_class", "multiplier"
            )))
            previous = self.option_rows.get(key)
            if key in allowed and (previous is None or row["sampled_at_utc"] >= previous["sampled_at_utc"]):
                self.option_rows[key] = row

    def refresh_quotes(self):
        self._render(self.snapshot())
        if (self.active is None and not self.busy and self.chains and self.display_stock in self.references
                and self.display_stock not in self.reference_errors and self.session is not None
                and not self.session.stop_event.is_set() and self.chain_mode.get() == "Automatic"):
            chain = self.chains.get(self.series.get())
            mode = self.configurations.get(self._config_key(chain), ("Automatic",))[0] if chain else ""
            if mode == "Automatic":
                self._choose_expiry()

    def _render(self, source=None):
        tables = self.table, self.strike_table, self.put_table
        if self.active is None:
            for table in tables:
                table.delete(*table.get_children())
            return
        source = source if source is not None else self.snapshot()
        keys = {(key.strike, key.right): key for key in self.active.contracts()}
        for index, strike in enumerate(self.active.strikes):
            prices = [source.price_for(keys[strike, right]) for right in ("C", "P")]
            values = [strike_text(strike)]
            for price in prices:
                pair = price.bid_ask if price is not None else None
                values.extend((
                    "" if price is None or price.bid is None else str(price.bid),
                    "" if price is None or price.ask is None else str(price.ask),
                    f"{(pair[0] + pair[1]) / 2:.4f}" if pair else "",
                ))
            values += [
                " / ".join(price.age() if price else "unknown" for price in prices),
                " / ".join(price.data_type if price else "Awaiting" for price in prices),
                " / ".join(price.state if price else "Awaiting quotes" for price in prices),
            ]
            for right in ("C", "P"):
                row = self.option_rows.get(keys[strike, right], {})
                values += ["" if row.get(name) is None else (
                    f"{row[name] * 100:.1f}" if name == "implied_volatility" else f"{row[name]:.4f}"
                ) for name in ("delta", "gamma", "implied_volatility")]
            iid = strike_text(strike)
            mapping = dict(zip(self.table["columns"], values))
            for table, content in (
                (self.table, values), (self.strike_table, (iid,)),
                (self.put_table, [mapping[name] for name in self.put_table["columns"]]),
            ):
                if table.exists(iid):
                    table.item(iid, values=content, tags=("alternate",) if index % 2 else ())
                else:
                    table.insert("", "end", iid=iid, values=content, tags=("alternate",) if index % 2 else ())
        wanted = {strike_text(value) for value in self.active.strikes}
        for table in tables:
            for iid in table.get_children():
                if iid not in wanted:
                    table.delete(iid)
            for index, strike in enumerate(self.active.strikes):
                table.move(strike_text(strike), "", index)

    def poll(self):
        for _ in range(500):
            try:
                kind, payload = self.events.get_nowait()
            except queue.Empty:
                break
            if self.closing:
                continue
            if kind == "chains":
                generation, symbol, chains, error = payload
                if generation != self.generation:
                    continue
                self.busy = False
                self.load_button.configure(state="normal")
                self.strikes.configure(state="normal")
                self.series_box.configure(state="readonly")
                self.expiry_box.configure(state="readonly")
                if error:
                    self.status.set(error)
                    messagebox.showerror("Option-chain lookup failed", error, parent=self)
                elif symbol != self.symbol.get().strip().upper() or chains[0].currency != self.currency.get().strip().upper():
                    self.status.set("Stock/currency changed during lookup; load the chain again.")
                else:
                    self.catalog[symbol, chains[0].currency] = chains
                    self.chains = {chain.label: chain for chain in chains}
                    self.series_box.configure(values=tuple(self.chains))
                    saved_series, saved_expiry = self.views.get((symbol, chains[0].currency), ("", ""))
                    self.series.set(saved_series if saved_series in self.chains else chains[0].label)
                    self._choose_series(saved_expiry)
            elif kind == "reference":
                generation, symbol, currency, reference, error = payload
                if generation == self.generation:
                    if reference is not None:
                        self.references[symbol, currency] = reference
                        self.reference_errors.pop((symbol, currency), None)
                    else:
                        self.reference_errors[symbol, currency] = error
            elif kind == "capacity":
                self.status.set(f"Chain browsing capacity: {payload}/199 after recording, stock and retained legs; "
                                "calls + puts use 2/strike." if payload else
                                "Chain browsing paused: quote lines reserved for recording, stock and retained legs.")
            elif kind == "retention":
                self.retention = payload
            elif kind == "batch":
                if not self.busy:
                    self.status.set(
                        f"{payload['symbol']} {payload['expiration']} | Page {payload['page']}/{payload['total']} "
                        f"{payload['phase']} | capacity {self.budget.capacity('chain')}/199. Previous pages cached."
                    )
            elif kind == "fatal":
                self.busy = False
                self.load_button.configure(state="normal")
                self.status.set(f"Quote connection failed: {payload}")
                messagebox.showerror("Option-chain quotes", str(payload), parent=self)
            elif kind == "log":
                self.status.set(str(payload))
            elif kind == "sample":
                self._remember(payload)
                self._render()
            elif kind == "closed":
                self.busy = False
                self.load_button.configure(state="normal")
                if self.session is not None and self.session.stop_event.is_set():
                    self.status.set("Chain quotes stopped. Cached bid/ask remain available for order entry.")
        if (not self.busy and not self.closing and self.active is None
                and self.chain_mode.get() == "Automatic" and self.display_stock in self.reference_errors
                and self.session is not None and not self.session.stop_event.is_set()):
            self.status.set(self.reference_errors[self.display_stock] + " Use Configure chain for manual selection.")
        needed, capacity = self.retention
        if (needed > capacity and self.session is not None and self.session.thread.is_alive()
                and not self.session.stop_event.is_set()):
            self.status.set(f"Quote capacity shortage: {needed} retained leg streams required; {capacity} available. "
                            "Free recording capacity; missing legs remain unavailable/cached.")

    def stop(self):
        if self.session is not None:
            self.session.stop()
        self.status.set("Stopping chain quotes; cached values remain available.")

    def close(self):
        self.closing = True
        self.stop()
        self.picker.destroy()
