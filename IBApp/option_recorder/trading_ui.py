from __future__ import annotations

import queue
import threading
import time
import tkinter as tk
from dataclasses import replace
from datetime import datetime
from decimal import Decimal
from tkinter import messagebox, ttk
from typing import Callable

from .core import Selection, Settings, utc_now
from .chain_ui import ChainPanel
from .desktop_style import FOREGROUND, PANEL, apply_trading_style, trading_style
from .option_order_ui import OptionOrderDialog
from .price_entry import PriceSpinbox
from .spread_ui import SpreadBuilder, SpreadEntry
from .spread_history import SavedSpread, SpreadHistory
from .spreads import MonitoredSnapshot, SpreadEstimate, estimate_spread, estimate_text, strike_text
from .subscription_budget import SubscriptionBudget
from .trading import (
    ACTIVE, CANCELED, DIRECT_ROUTES, TERMINAL, ComboTicket, OrderRecord, TradeLeg, TradingBroker, price_value,
)


class TradingTab(ttk.Frame):
    def __init__(self, parent, settings: Callable[[], Settings],
                 monitor: Callable[[], MonitoredSnapshot] | None = None,
                 budget: SubscriptionBudget | None = None):
        super().__init__(parent, padding=4)
        trading_style(self)
        self.read_settings = settings
        self.monitored_snapshot = monitor if monitor is not None else MonitoredSnapshot
        self.subscription_budget = budget if budget is not None else SubscriptionBudget()
        self.template_invalid = False
        self.template_dirty = False
        self.builder: SpreadBuilder | None = None
        self.current_estimate: SpreadEstimate | None = None
        self.follow_mid = tk.BooleanVar(value=True)
        self._setting_limit = False
        self._limit_traces = []
        self.underlying_summary = tk.StringVar(value="Underlying: select a stock / contract series.")
        self.next_price_refresh = 0.0
        self.mid_summary = tk.StringVar(value="Open Spread templates to use monitored strikes and prices.")
        self.broker: TradingBroker | None = None
        self.events: queue.Queue = queue.Queue()
        self.worker: threading.Thread | None = None
        self.cancel_event = threading.Event()
        self.connected = False
        self.busy = False
        self.closing = False
        self.closed = False
        self.legs: list[TradeLeg] = []
        self.editing_leg: int | None = None
        self.records: dict[str, OrderRecord] = {}
        self.last_canceled: str | None = None
        self.option_dialog: OptionOrderDialog | None = None
        self.canceled_picker: tk.Toplevel | None = None
        self.reprice_dialog: tk.Toplevel | None = None
        self.trading_settings: Settings | None = None
        self.order_legs: dict[str, tuple[TradeLeg, ...]] = {}
        self.order_quote_errors: dict[str, str] = {}
        self.history = SpreadHistory()
        self.history_loaded = False
        self.saved_spreads = ()
        self.displayed_spreads: dict[str, SavedSpread] = {}
        self.quote_spreads: dict[str, SavedSpread] = {}
        self.history_reviews: dict[str, ComboTicket] = {}
        self.stock_pages: dict[tuple[str, str], ttk.Frame] = {}
        self.selected_stock: tuple[str, str] | None = None
        self._last_chain_stock = None
        self._pane_ratios = .19, .47
        self.status = tk.StringVar(value="Disconnected. Connect to a LIVE account to trade.")
        self.order_details = tk.StringVar(value="Select an order to inspect or manage it.")
        self._build()
        self.winfo_toplevel().after(100, self._poll)

    def emit(self, kind, payload):
        self.events.put((kind, payload))

    def _field(self, frame, label, default, row, column, values=None, width=12, price=False):
        ttk.Label(frame, text=label).grid(row=row, column=column, sticky="w", padx=4, pady=4)
        variable = tk.StringVar(value=default)
        if values:
            widget = ttk.Combobox(frame, textvariable=variable, values=values, state="readonly", width=width)
        elif price:
            widget = PriceSpinbox(frame, textvariable=variable, width=width)
        else:
            widget = ttk.Entry(frame, textvariable=variable, width=width)
        widget.grid(row=row, column=column + 1, sticky="w", padx=4, pady=4)
        return variable, widget

    def _table(self, parent, columns, height):
        frame = ttk.Frame(parent, style="Desk.TFrame")
        frame.pack(fill="both", expand=True)
        table = ttk.Treeview(frame, columns=[key for key, _, _ in columns], show="headings", height=height,
                             style="Desk.Treeview")
        for key, label, width in columns:
            table.heading(key, text=label)
            table.column(key, width=width, minwidth=55)
        vertical = ttk.Scrollbar(frame, orient="vertical", command=table.yview)
        horizontal = ttk.Scrollbar(frame, orient="horizontal", command=table.xview)
        table.configure(yscrollcommand=vertical.set, xscrollcommand=horizontal.set)
        table.grid(row=0, column=0, sticky="nsew")
        vertical.grid(row=0, column=1, sticky="ns")
        horizontal.grid(row=1, column=0, sticky="ew")
        frame.rowconfigure(0, weight=1)
        frame.columnconfigure(0, weight=1)
        return table

    def _build(self):
        stocks = ttk.Frame(self)
        stocks.pack(fill="x", pady=(0, 3))
        self.stock_tabs = ttk.Notebook(stocks)
        self.stock_tabs.pack(side="left", fill="x", expand=True)
        self.stock_tabs.bind("<<NotebookTabChanged>>", self._stock_selected)
        ttk.Button(stocks, text="+ Add stock", command=self._focus_stock).pack(side="right")
        connection = ttk.Frame(self, padding=3)
        connection.pack(fill="x")
        self.port, _ = self._field(connection, "Live port", "7496", 0, 0, width=6)
        self.client, _ = self._field(connection, "Client", "20", 0, 2, width=5)
        self.account, self.account_box = self._field(connection, "Account", "", 0, 4, values=("",), width=16)
        self.connect_button = ttk.Button(connection, text="Connect", command=self._connect)
        self.connect_button.grid(row=0, column=6, padx=6)
        self.disconnect_button = ttk.Button(connection, text="Disconnect", command=self._disconnect, state="disabled")
        self.disconnect_button.grid(row=0, column=7, padx=6)
        self.trade_button = ttk.Button(connection, text="Trade option spreads", command=self._open_ticket)
        self.trade_button.grid(row=0, column=8, padx=8)
        self.vertical_panes = ttk.Panedwindow(self, orient="vertical")
        self.vertical_panes.pack(fill="both", expand=True, pady=3)
        self.vertical_panes.bind("<Configure>", self._size_panes)
        self.vertical_panes.bind("<ButtonRelease-1>", self._remember_panes)
        self.quote_panel = ttk.LabelFrame(self.vertical_panes, text="Quote panel", padding=3)
        self.vertical_panes.add(self.quote_panel, weight=1)
        self.quote_tree = self._table(self.quote_panel, (
            ("instrument", "Financial instrument", 360), ("bid", "Bid", 80), ("ask", "Ask", 80),
            ("mid", "Mid", 80), ("age", "Age", 65), ("source", "Data / status", 380),
        ), 3)
        self.quote_tree.configure(selectmode="extended")
        self.quote_tree.bind("<ButtonRelease-1>", self._spread_quote_clicked)
        self.quote_tree.bind("<Delete>", self._delete_quote_spreads)
        self.quote_tree.bind("<Button-3>", self._quote_context)
        self.quote_menu = tk.Menu(self.quote_tree, tearoff=False, background=PANEL, foreground=FOREGROUND,
                                 activebackground="#315e8b", activeforeground=FOREGROUND)
        self.quote_menu.add_command(label="Delete", accelerator="Del", command=self._delete_quote_spreads)
        self.workspace_tabs = ttk.Notebook(self.vertical_panes)
        self.vertical_panes.add(self.workspace_tabs, weight=1)
        strategy_workspace = ttk.Frame(self.workspace_tabs, padding=3)
        orders_workspace = ttk.Frame(self.workspace_tabs)
        log_workspace = ttk.Frame(self.workspace_tabs)
        self.workspace_tabs.add(strategy_workspace, text="Strategy Builder")
        self.workspace_tabs.add(orders_workspace, text="Orders")
        self.workspace_tabs.add(log_workspace, text="Log")
        self.workspace_tabs.select(orders_workspace)
        self.draft_tree = self._table(strategy_workspace, (
            ("action", "Action", 65), ("ratio", "Ratio", 55), ("instrument", "Draft option leg", 380),
            ("bid", "Bid", 70), ("ask", "Ask", 70), ("mid", "Mid", 70),
        ), 2)
        ttk.Button(strategy_workspace, text="Edit / submit spread...", command=self._open_ticket).pack(
            side="right", pady=3)
        ttk.Label(strategy_workspace, textvariable=self.mid_summary, wraplength=800).pack(
            side="left", fill="x", expand=True)
        self.activity = tk.Text(log_workspace, height=3, state="disabled", wrap="word")
        self.activity.pack(fill="both", expand=True)
        self.trade_ticket = tk.Toplevel(self)
        self.trade_ticket.withdraw()
        self.trade_ticket.title("Trade option spreads - LIVE limit order")
        self.trade_ticket.geometry("1100x580")
        self.trade_ticket.minsize(900, 480)
        self.trade_ticket.transient(self.winfo_toplevel())
        self.trade_ticket.protocol("WM_DELETE_WINDOW", self.trade_ticket.withdraw)
        entry_workspace = ttk.Frame(self.trade_ticket)
        entry_workspace.pack(fill="both", expand=True)
        ticket = ttk.LabelFrame(entry_workspace, text="Spread order entry", padding=4)
        ticket.pack(fill="both", expand=True)
        ttk.Label(ticket, textvariable=self.underlying_summary, wraplength=1050).pack(fill="x", pady=(2, 4))
        workspace = ttk.Frame(ticket)
        workspace.pack(fill="both", expand=True)
        self.entry_tabs = ttk.Notebook(workspace)
        self.entry_tabs.pack(fill="both", expand=True)
        self.template_page = ttk.Frame(self.entry_tabs)
        custom_page = ttk.Frame(self.entry_tabs)
        canvas = tk.Canvas(custom_page, highlightthickness=0, width=1, height=1)
        scroll = ttk.Scrollbar(custom_page, command=canvas.yview)
        scroll.pack(side="right", fill="y")
        canvas.pack(side="left", fill="both", expand=True)
        canvas.configure(yscrollcommand=scroll.set)
        custom = ttk.Frame(canvas, padding=3)
        window = canvas.create_window((0, 0), window=custom, anchor="nw")
        custom.bind("<Configure>", lambda event: canvas.configure(scrollregion=canvas.bbox("all")))
        canvas.bind("<Configure>", lambda event: canvas.itemconfigure(window, width=event.width))
        self.entry_tabs.add(self.template_page, text="Spread templates")
        self.entry_tabs.add(custom_page, text="Advanced / custom legs")
        self.history_page = ttk.Frame(self.entry_tabs, padding=8)
        self.entry_tabs.add(self.history_page, text="Previous spreads")
        ttk.Label(self.history_page, text="Accepted spread combinations are saved across restarts. "
                  "Loading creates a draft with current midpoint pricing, never an automatic order. "
                  "Right-click > Delete or press Delete to remove selected saved combinations.",
                  wraplength=950).pack(anchor="w", pady=5)
        self.history_tree = self._table(self.history_page, (
            ("combination", "Previous spread combination", 720), ("quantity", "Last quantity", 90),
            ("route", "Route", 70), ("used", "Last used (UTC)", 185),
        ), 6)
        ttk.Button(self.history_page, text="Load selected spread into draft", command=self._load_saved_spread).pack(
            side="right", pady=8)
        self.history_tree.bind("<Double-1>", lambda event: self._load_saved_spread())
        self.history_tree.bind("<Delete>", self._delete_saved_spreads)
        self.history_tree.bind("<Button-3>", self._history_context)
        self.history_menu = tk.Menu(self.history_tree, tearoff=False, background=PANEL, foreground=FOREGROUND,
                                    activebackground="#315e8b", activeforeground=FOREGROUND)
        self.history_menu.add_command(label="Delete", accelerator="Del", command=self._delete_saved_spreads)
        self.chain_panel = ChainPanel(
            self.vertical_panes, self.read_settings, self.subscription_budget, self._quote_client_exclusions
        )
        self.chain_panel.on_trade = self._open_option
        self.vertical_panes.add(self.chain_panel, weight=4)
        common = ttk.Frame(custom)
        common.pack(fill="x")
        self.symbol, _ = self._field(common, "Stock", "", 0, 0, width=10)
        self.currency, _ = self._field(common, "Currency", "USD", 0, 2, width=6)
        self.multiplier, _ = self._field(common, "Multiplier", "100", 1, 0, width=6)
        editor = ttk.Frame(custom)
        editor.pack(fill="x")
        self.expiration, self.expiration_box = self._field(
            editor, "Expiration", "", 0, 0, values=("",), width=12
        )
        self.expiration_box.configure(state="normal")
        self.strike, _ = self._field(editor, "Strike", "", 0, 2, width=9)
        self.right, _ = self._field(editor, "Type", "Call", 1, 0, values=("Call", "Put"), width=6)
        self.action, _ = self._field(editor, "Action", "BUY", 1, 2, values=("BUY", "SELL"), width=6)
        self.ratio, _ = self._field(editor, "Ratio", "1", 2, 0, width=5)
        self.trading_class, _ = self._field(common, "Class (optional)", "", 1, 2, width=10)
        ttk.Button(common, text="Add / update leg", command=self._add_leg).grid(row=2, column=0, columnspan=2)
        ttk.Button(common, text="Edit selected leg", command=self._edit_leg).grid(row=2, column=2, columnspan=2)
        ttk.Button(common, text="Remove selected leg", command=self._remove_leg).grid(row=3, column=0, columnspan=2)
        self.template_button = ttk.Button(common, text="Spread templates...", command=self._open_builder)
        self.template_button.grid(row=3, column=2, columnspan=2, padx=6)
        self.leg_tree = self._table(custom, (
            ("action", "Action", 65), ("ratio", "Ratio", 55), ("symbol", "Stock", 85),
            ("expiration", "Expiration", 110), ("strike", "Strike", 80), ("right", "Call / Put", 90),
            ("currency", "Currency", 75), ("multiplier", "Multiplier", 80), ("class", "Trading class", 100),
        ), 3)
        self.leg_tree.bind("<Double-1>", lambda event: self._edit_leg())
        controls = ttk.Frame(ticket)
        controls.pack(side="bottom", fill="x", before=workspace)
        limit = ttk.Frame(controls)
        limit.pack(fill="x", pady=(5, 0))
        self.route, _ = self._field(limit, "Route", "CBOE", 0, 0, values=DIRECT_ROUTES, width=7)
        self.quantity, _ = self._field(limit, "Qty", "1", 0, 2, width=5)
        self.net, _ = self._field(limit, "Net", "DEBIT", 0, 4, values=("DEBIT", "CREDIT"), width=8)
        self.limit, self.limit_box = self._field(limit, "Limit / share", "", 0, 6, width=9, price=True)
        self.tif, _ = self._field(limit, "TIF", "DAY", 0, 8, values=("DAY", "GTC"), width=6)
        for variable in (self.limit, self.net):
            self._limit_traces.append((variable, variable.trace_add("write", self._manual_limit_changed)))
        self.submit_button = ttk.Button(limit, text="Review & submit LIVE combo", command=self._review, state="disabled")
        self.submit_button.grid(row=0, column=10, padx=10)
        pricing = ttk.Frame(controls)
        pricing.pack(fill="x", pady=(5, 0))
        self.mid_button = ttk.Button(pricing, text="Use mid", command=self._use_mid, state="disabled")
        self.mid_button.pack(side="right", anchor="n", padx=5)
        self.follow_button = ttk.Checkbutton(pricing, text="Follow mid", variable=self.follow_mid,
                                             command=self._follow_mid_changed)
        self.follow_button.pack(side="right", anchor="n", padx=5)
        ttk.Label(pricing, textvariable=self.mid_summary, wraplength=730).pack(
            side="left", fill="x", expand=True
        )
        ttk.Label(controls, text="2-5 same-stock option legs; leg ratio x combo quantity = contracts. "
                  "One direct-exchange BAG order; unsupported spreads are rejected, never legged separately.",
                  wraplength=1100).pack(anchor="w", pady=(4, 0))

        orders = ttk.Frame(orders_workspace, padding=3)
        orders.pack(fill="both", expand=True)
        self.order_tree = self._table(orders, (
            ("id", "Order ID", 75), ("client", "Client", 60), ("account", "Account", 100),
            ("symbol", "Stock", 75), ("action", "Action", 65), ("type", "Type", 65),
            ("quantity", "Qty", 55), ("filled", "Filled", 55), ("remaining", "Remaining", 75),
            ("limit", "IB limit", 80), ("mid", "Current mid", 95), ("quote", "Quote status / age", 240),
            ("status", "Broker status", 120), ("pending", "Pending / note", 300),
        ), 2)
        self.order_tree.bind("<<TreeviewSelect>>", self._order_selected)
        details = ttk.Label(orders, textvariable=self.order_details, wraplength=1100)
        details.pack(side="bottom", before=self.order_tree.master, anchor="w", pady=(3, 0))
        manage = ttk.Frame(orders)
        manage.pack(side="bottom", before=self.order_tree.master, fill="x", pady=(3, 0))
        self.refresh_button = ttk.Button(manage, text="Refresh open orders", command=self._refresh, state="disabled")
        self.refresh_button.pack(side="left")
        self.new_price = tk.StringVar()
        self.reprice_button = ttk.Button(manage, text="Update price...", command=self._open_reprice,
                                        state="disabled")
        self.reprice_button.pack(side="left", padx=6)
        self.cancel_button = ttk.Button(manage, text="Cancel order", command=lambda: self._manage("cancel"),
                                       state="disabled")
        self.cancel_button.pack(side="left")
        self.resend_button = ttk.Button(manage, text="Resend canceled spread...", command=self._choose_canceled,
                                       state="disabled")
        self.resend_button.pack(side="left", padx=6)
        ttk.Label(self, textvariable=self.status, wraplength=1100).pack(
            side="bottom", before=self.vertical_panes, anchor="w", pady=(3, 0)
        )
        self.spread_entry = SpreadEntry(self.template_page, self._price_snapshot(),
                                        self._apply_spread, self._template_changed, wide=True)
        self.spread_entry.pack(fill="both", expand=True)
        self.entry_tabs.bind("<<NotebookTabChanged>>", self._entry_changed)
        apply_trading_style(self)

    def _size_panes(self, event=None):
        height = self.vertical_panes.winfo_height()
        if height > 200:
            for index, ratio in enumerate(self._pane_ratios):
                self.vertical_panes.sashpos(index, round(height * ratio))

    def _remember_panes(self, event=None):
        height = self.vertical_panes.winfo_height()
        if height > 200:
            self._pane_ratios = tuple(self.vertical_panes.sashpos(index) / height for index in (0, 1))

    def _open_ticket(self):
        self.workspace_tabs.select(0)
        self.trade_ticket.deiconify()
        self.trade_ticket.lift()
        self.refresh_prices()

    def _open_option(self, key, action):
        if self.busy or self.closing:
            self.status.set("Wait for the current trading request before opening another order ticket.")
            return
        if self.option_dialog is not None and self.option_dialog.winfo_exists():
            self.option_dialog.destroy()
        self.option_dialog = OptionOrderDialog(
            self, key, action, self.account.get, self._price_snapshot, self._review_option
        )
        self._sync_quote_tracking()
        self._controls()

    def _review_option(self, ticket):
        if self.broker is None or not self.connected:
            messagebox.showerror("Cannot review order", "Connect to a live account first.", parent=self)
            return
        self.status.set("Resolving the option before confirmation. No order has been submitted.")
        self._run("prepare_option", lambda: self.broker.prepare_option(ticket, self.cancel_event))

    def _focus_stock(self):
        self.chain_panel.symbol_entry.focus_set()
        self.chain_panel.symbol_entry.selection_range(0, "end")

    def _stock_selected(self, event=None):
        selected = self.stock_tabs.select()
        stock = next((key for key, page in self.stock_pages.items() if str(page) == selected), None)
        if stock is not None and stock != self.selected_stock:
            self.selected_stock = stock
            self.chain_panel.show_stock(*stock)
            self.refresh_prices()

    def _sync_stocks(self, snapshot):
        previous_stock = self.selected_stock
        stocks = list(dict.fromkeys(
            [(selection.symbol, selection.currency) for selection in snapshot.selections]
            + list(self.chain_panel.catalog)
            + [(saved.legs[0].key.symbol, saved.legs[0].key.currency) for saved in self.saved_spreads]
            + ([self.chain_panel.display_stock] if self.chain_panel.display_stock is not None else [])
        ))
        for stock in list(self.stock_pages):
            if stock not in stocks:
                self.stock_pages.pop(stock).destroy()
        for stock in stocks:
            if stock not in self.stock_pages:
                page = ttk.Frame(self.stock_tabs, style="Desk.TFrame")
                self.stock_pages[stock] = page
                self.stock_tabs.add(page, text=stock[0] if stock[1] == "USD" else " ".join(stock))
        changed = self.chain_panel.display_stock != self._last_chain_stock
        if changed and self.chain_panel.display_stock in stocks:
            self.selected_stock = self.chain_panel.display_stock
        elif self.selected_stock not in stocks:
            self.selected_stock = stocks[0] if stocks else None
        self._last_chain_stock = self.chain_panel.display_stock
        if self.selected_stock is not None:
            if self.selected_stock != previous_stock or not self.stock_tabs.select():
                self.stock_tabs.select(self.stock_pages[self.selected_stock])
            if self.chain_panel.display_stock is None:
                self.chain_panel.symbol.set(self.selected_stock[0])
                self.chain_panel.currency.set(self.selected_stock[1])

    def _refresh_quote_panel(self, snapshot):
        selection = self.quote_tree.selection()
        selected_spreads = {self.quote_spreads[iid].identity for iid in selection if iid in self.quote_spreads}
        focused = self.quote_spreads.get(self.quote_tree.focus())
        rows = []
        if self.selected_stock is not None:
            reference = self.chain_panel.references.get(self.selected_stock)
            if reference is not None and reference.reference is not None:
                age = f"{max(0, (utc_now() - datetime.fromisoformat(reference.received_at)).total_seconds()):.0f}s" \
                    if reference.received_at else "unknown"
                stock_mid = (reference.bid + reference.ask) / 2 \
                    if reference.bid is not None and reference.ask is not None and 0 <= reference.bid <= reference.ask else ""
                rows.append(("stock", (
                    f"{self.selected_stock[0]} stock ({reference.reference[1]} {reference.reference[0]:g})",
                    reference.bid if reference.bid is not None else "",
                    reference.ask if reference.ask is not None else "", stock_mid,
                    age, f"{reference.data_type} | "
                         f"{self.chain_panel.stock_states.get(self.selected_stock, 'Cached / not streaming')}",
                )))
        self.quote_spreads = {}
        for index, saved in enumerate(self.saved_spreads):
            if self.selected_stock is not None and (
                saved.legs[0].key.symbol, saved.legs[0].key.currency
            ) != self.selected_stock:
                continue
            identity = f"spread:{index}"
            self.quote_spreads[identity] = saved
            estimate, age, source = self._spread_quote(saved.legs, snapshot)
            rows.append((identity, (saved.label, f"{estimate.bid:.4f}" if estimate else "",
                                   f"{estimate.ask:.4f}" if estimate else "",
                                   f"{estimate.mid:.4f}" if estimate else "", age, source)))
        wanted = {iid for iid, _ in rows}
        for iid in self.quote_tree.get_children():
            if iid not in wanted:
                self.quote_tree.delete(iid)
        for index, (iid, values) in enumerate(rows):
            if self.quote_tree.exists(iid):
                self.quote_tree.item(iid, values=values)
            else:
                self.quote_tree.insert("", "end", iid=iid, values=values)
            self.quote_tree.move(iid, "", index)
        retained_selection = [iid for iid, saved in self.quote_spreads.items() if saved.identity in selected_spreads]
        if "stock" in selection and self.quote_tree.exists("stock"):
            retained_selection.insert(0, "stock")
        if tuple(retained_selection) != self.quote_tree.selection():
            self.quote_tree.selection_set(retained_selection)
        if focused is not None:
            self.quote_tree.focus(next((iid for iid, saved in self.quote_spreads.items()
                                        if saved.identity == focused.identity), ""))
        self.draft_tree.delete(*self.draft_tree.get_children())
        for index, leg in enumerate(self.legs):
            price = snapshot.price_for(replace(leg.key, exchange="SMART"))
            pair = price.bid_ask if price is not None else None
            self.draft_tree.insert("", "end", iid=str(index), values=(
                leg.action, leg.ratio, leg.key.label,
                price.bid if price is not None and price.bid is not None else "",
                price.ask if price is not None and price.ask is not None else "",
                f"{(pair[0] + pair[1]) / 2:.4f}" if pair else "",
            ))

    @staticmethod
    def _quote_legs(legs):
        return tuple(replace(leg, key=replace(leg.key, exchange="SMART")) for leg in legs)

    def _spread_quote(self, legs, snapshot):
        legs = self._quote_legs(legs)
        estimate = estimate_spread(legs, snapshot)
        if estimate is None:
            return None, "", "Awaiting valid leg bid/ask"
        prices = [snapshot.price_for(leg.key) for leg in legs]
        dates = [price.priced_at for price in prices]
        oldest = min(dates) if all(date is not None for date in dates) else None
        age = f"{max(0, (utc_now() - oldest).total_seconds()):.0f}s" if oldest is not None else "unknown"
        modes = ", ".join(sorted({price.data_type for price in prices}))
        state = "Cached" if not snapshot.recording or any(price.cached for price in prices) else "Streaming"
        return estimate, age, f"{modes} | {state} | Indicative leg-derived quote"

    def _spread_quote_clicked(self, event):
        if getattr(event, "state", 0) & 0x0005:
            return
        row = self.quote_tree.identify_row(event.y)
        saved = self.quote_spreads.get(row)
        column = self.quote_tree.identify_column(event.x)
        if saved is None or not column or self.busy or self.closing:
            return
        columns = self.quote_tree["displaycolumns"]
        columns = self.quote_tree["columns"] if columns == ("#all",) else columns
        index = int(column[1:]) - 1
        if not 0 <= index < len(columns) or columns[index] not in ("bid", "ask"):
            return
        estimate, _, _ = self._spread_quote(saved.legs, self._price_snapshot())
        if estimate is None:
            self.status.set("Cannot price this combination: one or more legs lack valid bid/ask.")
            return
        selling = columns[index] == "bid"
        legs = self._quote_legs(saved.legs)
        if selling:
            legs = tuple(replace(leg, action="SELL" if leg.action == "BUY" else "BUY") for leg in legs)
        self.route.set(saved.route)
        self.quantity.set(str(saved.quantity))
        self.tif.set(saved.tif)
        self._apply_custom_spread(legs)
        self._open_ticket()
        signed = -estimate.bid if selling else estimate.ask
        self._write_limit(f"{abs(signed):.4f}", "CREDIT" if signed < 0 else "DEBIT")
        self.follow_mid.set(False)
        self.status.set("SELL combination draft opened." if selling else "BUY combination draft opened.")

    def _sync_quote_tracking(self):
        active = [leg.key for identity, legs in self.order_legs.items()
                  if identity in self.records and self.records[identity].status in ACTIVE | {"PendingCancel"}
                  for leg in legs]
        if self.trade_ticket.state() != "withdrawn":
            if self.entry_tabs.select() == str(self.template_page):
                active.extend(self.spread_entry.quote_keys())
            else:
                active.extend(leg.key for leg in self._quote_legs(self.legs))
        if self.builder is not None and self.builder.winfo_exists():
            active.extend(self.builder.quote_keys())
        if self.option_dialog is not None and self.option_dialog.winfo_exists():
            active.append(replace(self.option_dialog.key, exchange="SMART"))
        saved = [leg.key for spread in self.saved_spreads
                 if self.selected_stock is None or (
                     spread.legs[0].key.symbol, spread.legs[0].key.currency
                 ) == self.selected_stock for leg in self._quote_legs(spread.legs)]
        active = tuple(dict.fromkeys(replace(key, exchange="SMART") for key in active))
        self.chain_panel.set_tracked(active, tuple(dict.fromkeys(saved)),
                                     allow_start=self.trading_settings is not None)

    def _refresh_order_prices(self, snapshot):
        for identity in self.order_tree.get_children():
            record = self.records[identity]
            if record.status not in ACTIVE | {"PendingCancel"}:
                self.order_tree.set(identity, "mid", "")
                self.order_tree.set(identity, "quote", "Order not working; leg quotes released")
                continue
            legs = self.order_legs.get(identity)
            estimate, age, source = self._spread_quote(legs, snapshot) if legs else (
                None, "", self.order_quote_errors.get(identity, "Resolving order legs")
            )
            self.order_tree.set(identity, "mid", f"{estimate.mid:.4f}" if estimate else "")
            self.order_tree.set(identity, "quote", f"{source} | {age}" if age else source)

    def _price_snapshot(self):
        recorder = self.monitored_snapshot()
        chain = self.chain_panel.snapshot()
        selections = []
        seen = set()
        for selection in (*recorder.selections, *chain.selections):
            keys = [key for key in selection.contracts() if key not in seen]
            for right in selection.rights:
                strikes = tuple(key.strike for key in keys if key.right == right)
                if strikes:
                    selections.append(replace(selection, strikes=strikes, rights=(right,)))
            seen.update(keys)
        prices = dict(recorder.prices)
        for key, price in chain.prices.items():
            previous = prices.get(key)
            if (previous is None or previous.bid_ask is None
                    or price.bid_ask is not None and price.priced_at is not None
                    and (previous.priced_at is None or price.priced_at > previous.priced_at)):
                prices[key] = price
        return MonitoredSnapshot(tuple(selections), prices, recorder.recording or chain.recording)

    def _quote_client_exclusions(self):
        clients = [int(self.client.get())]
        if self.broker is not None and (self.connected or self.busy):
            clients.append(self.broker.clientId)
        return tuple(clients)

    def _entry_changed(self, event=None):
        if self.entry_tabs.select() == str(self.template_page):
            self.template_dirty = False
            self._template_changed(self._inline_legs())
        else:
            self.template_invalid = False
            if self.entry_tabs.select() == str(self.history_page):
                self._refresh_saved_spreads()
            self._controls()

    def _refresh_saved_spreads(self):
        self.history_loaded = True
        try:
            records = self.history.load()
        except (OSError, ValueError) as exc:
            self.status.set(f"Cannot load previous spreads: {exc}")
            messagebox.showerror("Previous spreads", str(exc), parent=self.trade_ticket)
            return
        self._display_saved_spreads(records)

    def _display_saved_spreads(self, records):
        self.history_loaded = True
        self.saved_spreads = records
        self.displayed_spreads = {str(index): record for index, record in enumerate(records)}
        self.history_tree.delete(*self.history_tree.get_children())
        for identity, saved in self.displayed_spreads.items():
            self.history_tree.insert("", "end", iid=identity, values=(
                saved.label, saved.quantity, saved.route, saved.last_used_at,
            ))

    def _history_context(self, event):
        row = self.history_tree.identify_row(event.y)
        if not row:
            return
        if row not in self.history_tree.selection():
            self.history_tree.selection_set(row)
        self.history_tree.focus(row)
        self.history_tree.focus_set()
        self.history_menu.entryconfigure("Delete", state="disabled" if self.busy or self.closing else "normal")
        try:
            self.history_menu.tk_popup(event.x_root, event.y_root)
        finally:
            self.history_menu.grab_release()

    def _quote_context(self, event):
        row = self.quote_tree.identify_row(event.y)
        if not row:
            return
        if row not in self.quote_tree.selection():
            self.quote_tree.selection_set(row)
        self.quote_tree.focus(row)
        self.quote_tree.focus_set()
        deletable = any(iid in self.quote_spreads for iid in self.quote_tree.selection())
        self.quote_menu.entryconfigure(
            "Delete", state="normal" if deletable and not self.busy and not self.closing else "disabled"
        )
        try:
            self.quote_menu.tk_popup(event.x_root, event.y_root)
        finally:
            self.quote_menu.grab_release()

    def _delete_quote_spreads(self, event=None):
        selected = tuple(self.quote_spreads[iid] for iid in self.quote_tree.selection() if iid in self.quote_spreads)
        return self._delete_spreads(selected, self)

    def _delete_saved_spreads(self, event=None):
        selected = tuple(self.displayed_spreads[identity] for identity in self.history_tree.selection())
        return self._delete_spreads(selected, self.trade_ticket)

    def _delete_spreads(self, selected, parent):
        if self.busy or self.closing:
            self.status.set("Wait for the current trading request before deleting saved combinations.")
            return "break"
        if not selected:
            return "break"
        try:
            retained = self.history.delete(selected)
        except (OSError, ValueError) as exc:
            self.status.set(f"Cannot delete saved spreads: {exc}")
            messagebox.showerror("Delete saved spreads", str(exc), parent=parent)
            return "break"
        self._display_saved_spreads(retained)
        self._sync_quote_tracking()
        self._refresh_quote_panel(self._price_snapshot())
        self.status.set("Selected saved combinations deleted. Current draft and broker orders were not changed.")
        return "break"

    def _load_saved_spread(self):
        if self.busy or self.closing:
            return
        selection = self.history_tree.selection()
        if not selection:
            self.status.set("Select a previous spread to load.")
            return
        saved = self.displayed_spreads[selection[0]]
        self.entry_tabs.select(1)
        self.route.set(saved.route)
        self.tif.set(saved.tif)
        self.quantity.set(str(saved.quantity))
        self._apply_spread(saved.legs)

    def _save_accepted_spread(self, record):
        reference = record.order.orderRef
        if reference not in self.history_reviews:
            return
        if record.status in {"PreSubmitted", "Submitted", "Filled"} or record.filled > 0:
            ticket = self.history_reviews.pop(reference)
            try:
                self.saved_spreads = self.history.record(ticket)
                self.history_loaded = True
            except (OSError, ValueError) as exc:
                self.status.set(f"Order {record.order_id} accepted, but its spread could not be saved: {exc}")
                messagebox.showerror("Could not save spread combination",
                                     f"Order {record.order_id} is at IB. Only saving the reusable spread failed.\n{exc}",
                                     parent=self)
        elif record.status in CANCELED | {"Rejected"}:
            self.history_reviews.pop(reference)

    def _inline_legs(self):
        try:
            return self.spread_entry.legs()
        except ValueError:
            return None

    def _template_changed(self, legs):
        if self.entry_tabs.select() != str(self.template_page) or self.busy or self.closing:
            return
        self.template_invalid = legs is None
        if legs is None:
            self.legs = []
            self._show_legs()
            self.mid_summary.set(self.spread_entry.summary.get())
        else:
            self._apply_spread(legs)

    def _add_leg(self):
        try:
            symbol = self.symbol.get().strip().upper()
            currency = self.currency.get().strip().upper()
            multiplier = self.multiplier.get().strip()
            trading_class = self.trading_class.get().strip().upper()
            if not trading_class:
                classes = {chain.trading_class
                           for chain in self.chain_panel.catalog.get((symbol, currency), ())
                           if chain.multiplier == multiplier and chain.trading_class in (
                               symbol, symbol.replace(" ", "").replace(".", ""),
                           )}
                if len(classes) == 1:
                    trading_class = classes.pop()
            selection = Selection(
                symbol, self.expiration.get().strip(),
                (float(self.strike.get()),), ("C" if self.right.get() == "Call" else "P",),
                self.route.get(), currency, trading_class, multiplier,
            )
            selection.validate()
            ratio = int(self.ratio.get())
            if not 1 <= ratio <= 100:
                raise ValueError("Leg ratio must be between 1 and 100.")
            leg = TradeLeg(selection.contracts()[0], self.action.get(), ratio)
            if self.editing_leg is None:
                if len(self.legs) == 5:
                    raise ValueError("At most five legs are supported.")
                self.legs.append(leg)
            else:
                self.legs[self.editing_leg] = leg
            self.editing_leg = None
            self.entry_tabs.select(1)
            self.template_invalid = False
            self._show_legs()
        except ValueError as exc:
            messagebox.showerror("Invalid leg", str(exc), parent=self)

    def _show_legs(self):
        self.leg_tree.delete(*self.leg_tree.get_children())
        for index, leg in enumerate(self.legs):
            key = leg.key
            self.leg_tree.insert("", "end", iid=str(index), values=(
                leg.action, leg.ratio, key.symbol, key.expiration, strike_text(key.strike),
                "Call" if key.right == "C" else "Put", key.currency, key.multiplier, key.trading_class,
            ))
        self.follow_mid.set(True)
        self.refresh_prices(sync_entry=False)

    def _open_builder(self):
        if self.busy or self.closing:
            return
        snapshot = self._price_snapshot()
        catalog = tuple(chain for chains in self.chain_panel.catalog.values() for chain in chains)
        if self.builder is not None and self.builder.winfo_exists():
            self.builder.refresh(snapshot)
            self.builder.lift()
        else:
            self.builder = SpreadBuilder(self, snapshot, self._apply_custom_spread)
            self.builder.on_changed = lambda legs: self._sync_quote_tracking()
            self.builder.set_catalog(catalog)
            apply_trading_style(self.builder)

    def _apply_custom_spread(self, legs):
        self._apply_spread(legs)
        self.entry_tabs.select(1)

    def _apply_spread(self, legs: tuple[TradeLeg, ...]):
        if self.busy or self.closing:
            raise ValueError("Wait for the current trading action before replacing draft legs.")
        self.legs = list(legs)
        self.template_invalid = False
        self.editing_leg = None
        first = legs[0].key
        for name in ("symbol", "currency", "multiplier", "trading_class"):
            getattr(self, name).set(getattr(first, name))
        self._show_legs()
        self.status.set("Spread loaded into draft ticket. Set quantity/limit, then review. No order submitted.")

    def refresh_prices(self, sync_entry=True):
        if not self.history_loaded:
            self._refresh_saved_spreads()
        self._sync_quote_tracking()
        snapshot = self._price_snapshot()
        if self.option_dialog is not None and self.option_dialog.winfo_exists():
            self.option_dialog.refresh()
        self._sync_stocks(snapshot)
        self._refresh_quote_panel(snapshot)
        self._refresh_order_prices(snapshot)
        entry_snapshot = replace(snapshot, selections=tuple(
            selection for selection in snapshot.selections
            if self.selected_stock is None or (selection.symbol, selection.currency) == self.selected_stock
        ))
        pricing_legs = self._quote_legs(self.legs)
        self.current_estimate = estimate_spread(pricing_legs, snapshot)
        self.mid_summary.set(estimate_text(pricing_legs, snapshot))
        if self.builder is not None and self.builder.winfo_exists():
            self.builder.set_catalog(tuple(chain for chains in self.chain_panel.catalog.values() for chain in chains))
            self.builder.refresh(snapshot)
        if hasattr(self, "spread_entry"):
            previous = self._inline_legs()
            self.spread_entry.set_catalog(tuple(
                chain for stock, chains in self.chain_panel.catalog.items()
                if self.selected_stock is None or stock == self.selected_stock for chain in chains
            ))
            self.spread_entry.refresh(entry_snapshot)
            current = self._inline_legs()
            if self.busy and previous != current:
                self.template_dirty = True
            if (sync_entry and self.entry_tabs.select() == str(self.template_page)
                    and (previous != current or not self.legs or self.template_dirty) and not self.busy):
                self.template_dirty = False
                self._template_changed(current)
        if self.follow_mid.get() and not self.busy and not self.closing:
            if 2 <= len(self.legs) <= 5 and self.current_estimate is not None:
                self._set_mid_limit(self.current_estimate)
            else:
                self._write_limit("", "DEBIT")
        self._refresh_underlying()
        expirations = sorted({expiry for stock, chains in self.chain_panel.catalog.items()
                              if stock == (self.symbol.get().strip().upper(), self.currency.get().strip().upper())
                              for chain in chains for expiry in chain.expirations})
        self.expiration_box.configure(values=expirations)
        self._sync_quote_tracking()
        self._controls()

    def _refresh_underlying(self):
        stock = (self.legs[0].key.symbol, self.legs[0].key.currency) if self.legs else None
        if stock is None and self.entry_tabs.select() != str(self.template_page) and self.symbol.get():
            stock = self.symbol.get().strip().upper(), self.currency.get().strip().upper()
        if stock is None and hasattr(self, "spread_entry"):
            choices = self.spread_entry.series_keys.get(self.spread_entry.variables["series"].get(), ())
            stock = (choices[0].symbol, choices[0].currency) if choices else self.selected_stock
        if stock is None:
            self.underlying_summary.set("Underlying: select a stock / contract series.")
            return
        quote = self.chain_panel.references.get(stock)
        if quote is None or quote.reference is None:
            self.underlying_summary.set(
                f"Underlying {stock[0]}: no stock quote available. Load its option chain to stream the stock."
            )
            return
        value, source = quote.reference
        state = self.chain_panel.stock_states.get(
            stock, "Cached / not streaming" if self.chain_panel.display_stock == stock else "Cached / not active stock"
        )
        age = f"{max(0, (utc_now() - datetime.fromisoformat(quote.received_at)).total_seconds()):.0f}s" \
            if quote.received_at else "unknown"
        self.underlying_summary.set(
            f"Underlying {stock[0]}: {value:g} {stock[1]} ({source}) | "
            f"Bid {quote.bid if quote.bid is not None else '-'} / Ask {quote.ask if quote.ask is not None else '-'}"
            f" | {quote.data_type} | {state} | age {age}"
        )

    def _manual_limit_changed(self, *args):
        if not self._setting_limit:
            self.follow_mid.set(False)

    def _follow_mid_changed(self):
        if self.follow_mid.get():
            self.refresh_prices()

    def _write_limit(self, value, net):
        self._setting_limit = True
        try:
            self.limit.set(value)
            self.net.set(net)
        finally:
            self._setting_limit = False

    def _use_mid(self):
        if self.busy or self.closing:
            return
        self.follow_mid.set(True)
        self.refresh_prices()
        if self.current_estimate is None:
            messagebox.showerror("Mid unavailable", "Every leg needs valid monitored bid/ask.", parent=self)
            return
        self._set_mid_limit(self.current_estimate)
        self.status.set("Following the indicative midpoint. Edit the limit or uncheck Follow mid for a manual price.")

    def _set_mid_limit(self, estimate: SpreadEstimate):
        mid = estimate.mid
        self._write_limit(format(abs(mid), "f"), "CREDIT" if mid < 0 else "DEBIT")

    def _edit_leg(self):
        selected = self.leg_tree.selection()
        if not selected:
            return
        self.editing_leg = int(selected[0])
        leg = self.legs[self.editing_leg]
        for name in ("symbol", "expiration", "currency", "multiplier", "trading_class"):
            getattr(self, name).set(getattr(leg.key, name))
        self.strike.set(strike_text(leg.key.strike))
        self.action.set(leg.action)
        self.ratio.set(str(leg.ratio))
        self.right.set("Call" if leg.key.right == "C" else "Put")

    def _remove_leg(self):
        for index in sorted((int(i) for i in self.leg_tree.selection()), reverse=True):
            del self.legs[index]
        self.editing_leg = None
        self._show_legs()

    def _run(self, kind, operation):
        if self.busy or self.closing:
            return
        self.busy = True
        self._controls()

        def work():
            try:
                result, error = operation(), ""
            except Exception as exc:
                result, error = None, f"{type(exc).__name__}: {exc}"
            self.emit("job", (kind, result, error))

        self.worker = threading.Thread(target=work, name=f"trading-{kind}", daemon=True)
        self.worker.start()

    def _connect(self):
        if self.busy or self.connected or self.closing:
            return
        try:
            settings = self.read_settings()
            client_id = int(self.client.get())
            if client_id == settings.client_id or client_id <= 0:
                raise ValueError("Use a nonzero trading client ID different from the recorder client ID.")
            chain = self.chain_panel.session
            if chain is not None and chain.thread.is_alive() and chain.settings.client_id == client_id:
                raise ValueError("Trading and active chain quotes must use different client IDs.")
            settings = replace(settings, client_id=client_id, port=int(self.port.get()))
            settings.validate()
        except ValueError as exc:
            messagebox.showerror("Trading connection", str(exc), parent=self)
            return
        previous = self.broker
        broker = TradingBroker(lambda kind, payload: self.emit("broker", (broker, kind, payload)))
        self.broker = broker
        self.trading_settings = settings
        self.cancel_event = threading.Event()
        if self.canceled_picker is not None and self.canceled_picker.winfo_exists():
            self.canceled_picker.destroy()
        self.records.clear()
        self.order_legs.clear()
        self.order_quote_errors.clear()
        if self.reprice_dialog is not None and self.reprice_dialog.winfo_exists():
            self.reprice_dialog.destroy()
        self.reprice_dialog = None
        self.last_canceled = None
        self.order_tree.delete(*self.order_tree.get_children())
        self.status.set("Connecting to live trading session...")

        def connect():
            if previous is not None:
                previous.close()
            try:
                broker.connect_live(settings, self.cancel_event)
            except Exception:
                broker.close()
                raise
            return broker.accounts

        self._run("connect", connect)

    def _disconnect(self):
        if self.broker is not None:
            self._run("disconnect", self.broker.close)

    def _ticket(self):
        ticket = ComboTicket(
            self.account.get(), tuple(replace(leg, key=replace(leg.key, exchange=self.route.get()))
                                      for leg in self.legs),
            int(self.quantity.get()), price_value(self.limit.get()), self.net.get(), self.tif.get(),
            self.route.get(),
        )
        ticket.validate()
        return ticket

    def _review(self):
        try:
            if self.follow_mid.get():
                self.refresh_prices()
            ticket = self._ticket()
            if self.broker is None or not self.connected:
                raise ValueError("Connect to a live account first.")
        except ValueError as exc:
            messagebox.showerror("Cannot review order", str(exc), parent=self)
            return
        self.status.set("Resolving every leg before confirmation. No order has been submitted.")
        self._run("prepare", lambda: self.broker.prepare(ticket, self.cancel_event))

    def _refresh(self):
        if self.broker is not None:
            self._run("refresh", self.broker.refresh_orders)

    def _selected_record(self):
        selected = self.order_tree.selection()
        return self.records.get(selected[0]) if selected else None

    def _order_selected(self, event=None):
        record = self._selected_record()
        if record is not None:
            self.new_price.set(str(record.order.lmtPrice))
            self._show_order_details(record)
        self._controls()

    def _show_order_details(self, record):
        legs = "; ".join(f"{leg.action} {leg.ratio} x IB {leg.conId}"
                         for leg in record.contract.comboLegs or [])
        ownership = "Editable by this client" if self.broker and record.client_id == self.broker.clientId \
            else "Other API client: view-only"
        self.order_details.set(
            f"{ownership} | {record.contract.secType} | route {record.contract.exchange} | "
            f"{legs or record.contract.localSymbol} | "
            f"{record.pending or record.note}"
        )

    def _manage(self, operation):
        if self.broker is None or self.busy:
            return
        try:
            selected = self.records.get(self.last_canceled) if operation == "resend" else self._selected_record()
            if selected is None:
                raise ValueError("No canceled spread is available." if operation == "resend" else "Select an order first.")
            record = self.broker.get_order(selected.key)
            limit = None if operation == "cancel" else price_value(self.new_price.get())
            if operation == "resend" and limit == Decimal(str(record.order.lmtPrice)):
                raise ValueError("Enter an updated limit price before resending.")
        except ValueError as exc:
            messagebox.showerror("Cannot manage order", str(exc), parent=self)
            return
        self._manage_record(operation, record, limit)

    def _open_reprice(self):
        if self.broker is None or self.busy or self.closing:
            return
        selected = self._selected_record()
        if selected is None:
            return
        record = self.broker.get_order(selected.key)
        if record.status not in ACTIVE or record.pending or record.client_id != self.broker.clientId:
            self.status.set("Select an editable active order and wait for pending changes.")
            return
        self.refresh_prices()
        legs = self.order_legs.get(f"{record.client_id}:{record.order_id}", ())
        estimate, age, source = self._spread_quote(legs, self._price_snapshot())
        if self.reprice_dialog is not None and self.reprice_dialog.winfo_exists():
            self.reprice_dialog.destroy()
        dialog = self.reprice_dialog = tk.Toplevel(self)
        dialog.title(f"Update price - LIVE order {record.order_id}")
        dialog.transient(self.winfo_toplevel())
        dialog.geometry("620x220")
        self.reprice_price = tk.StringVar(value=f"{estimate.mid:.4f}" if estimate else "")
        ttk.Label(dialog, text=f"Order {record.order_id}: {record.contract.symbol} {record.contract.secType}\n"
                  f"Current limit: {record.order.lmtPrice}\n{source} | {age or 'Mid unavailable'}",
                  padding=10, wraplength=590).pack(fill="x")
        inputs = ttk.Frame(dialog, padding=10)
        inputs.pack(fill="x")
        ttk.Label(inputs, text="New signed IB limit:").pack(side="left")
        entry = self.reprice_box = PriceSpinbox(
            inputs, textvariable=self.reprice_price, signed=record.contract.secType == "BAG", width=16
        )
        entry.pack(side="left", padx=8)
        ttk.Label(dialog, text="Starts at the current midpoint when available. Edit manually, then review.\n"
                  "Missing quotes leave this blank; the old limit is not substituted.",
                  padding=10, wraplength=590).pack(fill="x")

        def review():
            if self.busy or self.closing or self.broker is None or not self.connected:
                return
            try:
                current = self.broker.get_order(record.key)
                if current.status not in ACTIVE or current.pending:
                    raise ValueError("This order is no longer editable. Refresh orders.")
                limit = price_value(self.reprice_price.get())
                if current.contract.secType == "OPT" and limit < 0:
                    raise ValueError("A standalone option limit cannot be negative.")
            except ValueError as exc:
                messagebox.showerror("Cannot update price", str(exc), parent=dialog)
                return
            self._manage_record("reprice", current, limit)

        self.reprice_review_button = ttk.Button(inputs, text="Review LIVE update", command=review)
        self.reprice_review_button.pack(side="right")
        apply_trading_style(dialog)
        entry.focus_set()
        entry.selection_range(0, "end")

    def _manage_record(self, operation, record, limit):
        quantity = record.order.totalQuantity - record.filled if operation == "resend" else record.order.totalQuantity
        text = (
            f"LIVE account {record.order.account}\nOrder {record.order_id}, client {record.client_id}\n"
            f"{record.order.action} {quantity} x {record.contract.symbol} {record.contract.secType}\n"
            f"Broker status: {record.status}; filled: {record.filled}\n"
            f"Current signed IB limit: {record.order.lmtPrice}\n"
            + "\n".join(f"{leg.action} ratio {leg.ratio}, IB contract {leg.conId}"
                        for leg in record.contract.comboLegs or []) + "\n"
            + (f"New signed IB limit: {limit}\n" if limit is not None else "")
            + ("Resend creates a NEW order for the unfilled quantity only.\n" if operation == "resend" else "")
            + "Continue?"
        )
        if not messagebox.askyesno(f"Confirm LIVE {operation}", text, parent=self, default="no", icon="warning"):
            return
        if operation == "cancel":
            def request_cancel():
                self.broker.cancel(record.key, record.revision)
                return record.key
            self._run("cancel", request_cancel)
        elif operation == "reprice":
            self._run("reprice", lambda: self.broker.reprice(record.key, limit, record.revision))
        else:
            self._run("resend", lambda: self.broker.resend(record.key, limit, record.revision))

    def _canceled_candidates(self):
        return [
            record for record in self.records.values()
            if self.broker is not None and record.client_id == self.broker.clientId
            and record.status in CANCELED and not record.pending and record.fill_known
            and record.contract.secType == "BAG" and record.order.orderType == "LMT"
            and record.order.totalQuantity > record.filled
        ]

    def _choose_canceled(self):
        if not self.connected or self.busy or self.closing:
            return
        candidates = self._canceled_candidates()
        if not candidates:
            return
        if self.canceled_picker is not None and self.canceled_picker.winfo_exists():
            self.canceled_picker.destroy()
        picker = self.canceled_picker = tk.Toplevel(self)
        picker.title("Choose a canceled spread to resend")
        picker.transient(self.winfo_toplevel())
        picker.geometry("750x330")
        ttk.Label(picker, text="Canceled spreads are hidden from Orders. Select one to review a resend "
                  "of its unfilled quantity only.", wraplength=720, padding=8).pack(fill="x")
        table = self._table(picker, (
            ("id", "Order ID", 80), ("stock", "Stock", 100), ("quantity", "Original qty", 90),
            ("filled", "Filled", 70), ("unfilled", "Unfilled", 85), ("limit", "Previous signed limit", 150),
        ), 5)
        for record in candidates:
            table.insert("", "end", iid=f"{record.client_id}:{record.order_id}", values=(
                record.order_id, record.contract.symbol, record.order.totalQuantity, record.filled,
                record.order.totalQuantity - record.filled, record.order.lmtPrice,
            ))
        controls = ttk.Frame(picker, padding=8)
        controls.pack(fill="x")
        ttk.Label(controls, text="New signed IB limit:").pack(side="left")
        self.resend_price_box = PriceSpinbox(controls, textvariable=self.new_price, signed=True, width=12)
        self.resend_price_box.pack(side="left", padx=8)

        def selected(event=None):
            selection = table.selection()
            record = self.records.get(selection[0]) if selection else None
            if record is not None:
                self.new_price.set(str(record.order.lmtPrice))

        def review():
            if not self.connected or self.busy or self.closing:
                self.status.set("Connect to trading and finish the current request before reviewing a resend.")
                return
            selection = table.selection()
            if selection:
                self.last_canceled = selection[0]
                picker.destroy()
                self._manage("resend")

        table.bind("<<TreeviewSelect>>", selected)
        ttk.Button(controls, text="Review LIVE resend", command=review).pack(side="right")
        table.selection_set(self.last_canceled if self.last_canceled in table.get_children()
                            else table.get_children()[0])
        selected()
        apply_trading_style(picker)

    def _controls(self):
        available = self.connected and not self.busy and not self.closing
        if self.option_dialog is not None and self.option_dialog.winfo_exists():
            self.option_dialog.review_button.configure(state="normal" if available else "disabled")
        self.trade_button.configure(state="disabled" if self.busy or self.closing else "normal")
        self.template_button.configure(state="normal" if not self.busy and not self.closing else "disabled")
        self.mid_button.configure(state="normal" if self.current_estimate is not None
                                  and not self.busy and not self.closing else "disabled")
        self.follow_button.configure(state="disabled" if self.busy or self.closing else "normal")
        self.connect_button.configure(state="normal" if not self.busy and not self.connected else "disabled")
        for button in (self.disconnect_button, self.submit_button, self.refresh_button):
            button.configure(state="normal" if available else "disabled")
        if self.template_invalid or self.template_dirty:
            self.submit_button.configure(state="disabled")
        if hasattr(self, "spread_entry"):
            for box in self.spread_entry.boxes.values():
                box.configure(state="disabled" if self.busy or self.closing else "readonly")
            selected = self.entry_tabs.select()
            for tab in self.entry_tabs.tabs():
                self.entry_tabs.tab(
                    tab, state="disabled" if (self.busy or self.closing) and tab != selected else "normal"
                )
        record = self._selected_record()
        own = available and record is not None and self.broker is not None \
            and record.client_id == self.broker.clientId and not record.pending
        self.reprice_button.configure(state="normal" if own and record.status in ACTIVE
                                      and record.order.orderType == "LMT" else "disabled")
        self.cancel_button.configure(state="normal" if own and record.status in ACTIVE else "disabled")
        resend = available and bool(self._canceled_candidates())
        self.resend_button.configure(state="normal" if resend else "disabled")

    def _show_order(self, record):
        identity = f"{record.client_id}:{record.order_id}"
        previous = self.records.get(identity)
        if previous is not None and record.revision < previous.revision:
            return
        self.records[identity] = record
        self._save_accepted_spread(record)
        if record.status in ACTIVE | {"PendingCancel"} and self.broker is not None:
            self.broker.request_order_quotes(record)
        else:
            self.order_legs.pop(identity, None)
            self.order_quote_errors.pop(identity, None)
        self._sync_quote_tracking()
        if record.status in TERMINAL:
            selected = identity in self.order_tree.selection()
            if self.order_tree.exists(identity):
                self.order_tree.delete(identity)
            if (record.status in CANCELED and record.contract.secType == "BAG"
                    and self.broker is not None and record.client_id == self.broker.clientId):
                self.last_canceled = identity
            if selected:
                self.order_details.set("")
            if record.status == "Rejected":
                self.status.set(f"Order {record.order_id}: Rejected. {record.note}")
                if previous is None or previous.status != "Rejected":
                    messagebox.showerror(
                        "Order rejected",
                        f"IB rejected order {record.order_id}.\n"
                        f"Route: {record.contract.exchange} | Type: {record.order.orderType}\n\n"
                        f"{record.note}\n\nNo automatic retry or separate-leg fallback was sent.",
                        parent=self,
                    )
            else:
                self.status.set(f"Order {record.order_id}: {'Canceled' if record.status in CANCELED else 'Filled'}.")
            self._controls()
            return
        values = (
            record.order_id, record.client_id, record.order.account, record.contract.symbol,
            record.order.action, record.order.orderType, record.order.totalQuantity, record.filled,
            record.remaining, record.order.lmtPrice, "", "Resolving order legs",
            "Canceled" if record.status in CANCELED else record.status, record.pending or record.note,
        )
        if self.order_tree.exists(identity):
            self.order_tree.item(identity, values=values)
        else:
            self.order_tree.insert("", "end", iid=identity, values=values)
        if not self.order_tree.selection():
            self.order_tree.selection_set(identity)
        if identity in self.order_tree.selection():
            self._show_order_details(record)
            if record.status in CANCELED:
                self.status.set(f"Order {record.order_id}: Canceled.")
        self._controls()

    def _poll(self):
        if not self.closing:
            self.chain_panel.poll()
        for _ in range(500):
            try:
                kind, payload = self.events.get_nowait()
            except queue.Empty:
                break
            if kind == "broker":
                source, kind, payload = payload
                if source is not self.broker:
                    continue
            if kind == "order":
                self._show_order(payload)
            elif kind == "order_legs":
                key, legs, error = payload
                identity = f"{key[0]}:{key[1]}"
                record = self.records.get(identity)
                if record is not None and record.status in ACTIVE | {"PendingCancel"}:
                    self.order_legs[identity] = legs
                    if error:
                        self.order_quote_errors[identity] = f"Quotes unavailable: {error}"
                        self.status.set(self.order_quote_errors[identity])
                    else:
                        self.order_quote_errors.pop(identity, None)
                    self._sync_quote_tracking()
            elif kind == "accounts":
                self.account_box.configure(values=payload)
                self.account.set(payload[0] if payload else "")
            elif kind == "disconnected":
                self.connected = False
                self.status.set("Trading disconnected. Orders may still be working at IB; reconnect and refresh.")
            elif kind == "log":
                self.status.set(str(payload))
                self.activity.configure(state="normal")
                self.activity.insert("end", str(payload) + "\n")
                if int(self.activity.index("end-1c").split(".")[0]) > 500:
                    self.activity.delete("1.0", "100.0")
                self.activity.see("end")
                self.activity.configure(state="disabled")
            elif kind == "job":
                operation, result, error = payload
                self.busy = False
                if self.closing:
                    continue
                if error:
                    self.status.set(error)
                    messagebox.showerror("Trading request failed", error, parent=self)
                elif operation == "connect":
                    self.connected = True
                    self.account_box.configure(values=result)
                    self.account.set(result[0])
                    self.status.set("Connected to LIVE trading. Review and confirmation required before every order.")
                elif operation == "disconnect":
                    self.connected = False
                    self.status.set("Disconnected. Existing orders are not canceled.")
                elif operation == "cancel":
                    record = self.records.get(f"{result[0]}:{result[1]}")
                    if record is not None and record.status in CANCELED:
                        self.status.set(f"Order {record.order_id}: Canceled.")
                    else:
                        self.status.set("Cancel requested. Waiting for IB acknowledgment.")
                elif operation in ("prepare", "prepare_option"):
                    standalone = operation == "prepare_option"
                    if messagebox.askyesno("Confirm LIVE option order" if standalone else "Confirm LIVE combo order",
                                           result.summary() + "\n\nSubmit this order?",
                                           parent=self, default="no", icon="warning"):
                        if standalone:
                            self._run("submit_option", lambda p=result: self.broker.submit_option(p))
                        else:
                            self.history_reviews[f"IBApp-{result.token[:16]}"] = result.ticket
                            self._run("submit", lambda p=result: self.broker.submit(p))
                    else:
                        self.broker.discard(result)
                        self.status.set("Submission declined. No order was placed.")
                else:
                    record = self.records.get(f"{self.broker.clientId}:{result}") \
                        if self.broker is not None and operation in ("submit", "submit_option", "resend") else None
                    if record is not None and record.status == "Rejected":
                        self.status.set(f"Order {record.order_id}: Rejected. {record.note}")
                    else:
                        if operation == "submit_option":
                            if self.option_dialog is not None and self.option_dialog.winfo_exists():
                                self.option_dialog.destroy()
                            self.option_dialog = None
                        elif operation == "submit":
                            self.trade_ticket.withdraw()
                        elif operation == "reprice":
                            if self.reprice_dialog is not None and self.reprice_dialog.winfo_exists():
                                self.reprice_dialog.destroy()
                            self.reprice_dialog = None
                        self.status.set(f"{operation.capitalize()} request sent. Wait for broker acknowledgment; "
                                        "a request is not a confirmed fill or cancellation.")
            self._controls()
        now = time.monotonic()
        if not self.closing and now >= self.next_price_refresh:
            self.chain_panel.refresh_quotes()
            self.refresh_prices()
            self.next_price_refresh = now + 1
        if not self.closed:
            self.winfo_toplevel().after(100, self._poll)

    def close(self):
        self.closing = True
        if self.reprice_dialog is not None and self.reprice_dialog.winfo_exists():
            self.reprice_dialog.destroy()
        for variable, callback in self._limit_traces:
            variable.trace_remove("write", callback)
        self._limit_traces.clear()
        if self.builder is not None and self.builder.winfo_exists():
            self.builder.destroy()
        self.cancel_event.set()
        self.chain_panel.close()
        self.spread_entry.destroy()
        self.trade_ticket.destroy()
        if self.option_dialog is not None and self.option_dialog.winfo_exists():
            self.option_dialog.destroy()
        if self.canceled_picker is not None and self.canceled_picker.winfo_exists():
            self.canceled_picker.destroy()
        if self.canceled_picker is not None and self.canceled_picker.winfo_exists():
            self.canceled_picker.destroy()
        worker, broker = self.worker, self.broker

        def finish():
            try:
                if worker is not None and worker.is_alive():
                    worker.join()
                if broker is not None:
                    broker.close()
                if self.chain_panel.session is not None:
                    self.chain_panel.session.thread.join()
            finally:
                self.closed = True

        threading.Thread(target=finish, name="trading-close", daemon=True).start()
