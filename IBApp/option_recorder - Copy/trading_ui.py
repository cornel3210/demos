from __future__ import annotations

import queue
import threading
import time
import tkinter as tk
from dataclasses import replace
from decimal import Decimal
from tkinter import messagebox, ttk
from typing import Callable

from .core import Selection, Settings
from .spread_ui import SpreadBuilder
from .spreads import MonitoredSnapshot, SpreadEstimate, estimate_spread, estimate_text, strike_text
from .trading import (
    ACTIVE, CANCELED, DIRECT_ROUTES, ComboTicket, OrderRecord, TradeLeg, TradingBroker, price_value,
)


class TradingTab(ttk.Frame):
    def __init__(self, parent, settings: Callable[[], Settings],
                 monitor: Callable[[], MonitoredSnapshot] | None = None):
        super().__init__(parent, padding=10)
        self.read_settings = settings
        self.monitored_snapshot = monitor if monitor is not None else MonitoredSnapshot
        self.builder: SpreadBuilder | None = None
        self.current_estimate: SpreadEstimate | None = None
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
        self.status = tk.StringVar(value="Disconnected. Connect to a LIVE account to trade.")
        self.order_details = tk.StringVar(value="Select an order to inspect or manage it.")
        self._build()
        self.winfo_toplevel().after(100, self._poll)

    def emit(self, kind, payload):
        self.events.put((kind, payload))

    def _field(self, frame, label, default, row, column, values=None, width=12):
        ttk.Label(frame, text=label).grid(row=row, column=column, sticky="w", padx=4, pady=4)
        variable = tk.StringVar(value=default)
        widget = (ttk.Combobox(frame, textvariable=variable, values=values, state="readonly", width=width)
                  if values else ttk.Entry(frame, textvariable=variable, width=width))
        widget.grid(row=row, column=column + 1, sticky="w", padx=4, pady=4)
        return variable, widget

    def _table(self, parent, columns, height):
        frame = ttk.Frame(parent)
        frame.pack(fill="both", expand=True)
        table = ttk.Treeview(frame, columns=[key for key, _, _ in columns], show="headings", height=height)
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
        ttk.Label(self, text="LIVE trading - limit orders only; every action requires confirmation.",
                  font=("Segoe UI", 12, "bold")).pack(anchor="w", pady=(0, 6))
        connection = ttk.LabelFrame(self, text="Independent trading connection", padding=5)
        connection.pack(fill="x")
        self.port, _ = self._field(connection, "Live port", "7496", 0, 0, width=8)
        self.client, _ = self._field(connection, "Trading client ID", "20", 0, 2, width=8)
        self.account, self.account_box = self._field(connection, "Account", "", 0, 4, values=("",), width=16)
        self.connect_button = ttk.Button(connection, text="Connect", command=self._connect)
        self.connect_button.grid(row=0, column=6, padx=6)
        self.disconnect_button = ttk.Button(connection, text="Disconnect", command=self._disconnect, state="disabled")
        self.disconnect_button.grid(row=0, column=7, padx=6)
        ttk.Label(
            connection,
            text="Uses the configured Host with a separate client ID. Live U-accounts only; DU paper accounts are blocked. "
                 "TWS Read-Only API must be off.",
            wraplength=1100,
        ).grid(row=1, column=0, columnspan=8, sticky="w", padx=4)

        ticket = ttk.LabelFrame(self, text="Spread ticket - templates or custom 2-5 legs", padding=6)
        ticket.pack(fill="both", expand=True, pady=8)
        common = ttk.Frame(ticket)
        common.pack(fill="x")
        self.symbol, _ = self._field(common, "Stock", "", 0, 0, width=10)
        self.currency, _ = self._field(common, "Currency", "USD", 0, 2, width=6)
        self.multiplier, _ = self._field(common, "Multiplier", "100", 0, 4, width=6)
        self.route, _ = self._field(common, "Direct route", "CBOE", 0, 6, values=DIRECT_ROUTES, width=8)
        editor = ttk.Frame(ticket)
        editor.pack(fill="x")
        self.expiration, _ = self._field(editor, "Expiration", "", 0, 0, width=12)
        self.strike, _ = self._field(editor, "Strike", "", 0, 2, width=9)
        self.right, _ = self._field(editor, "Type", "Call", 0, 4, values=("Call", "Put"), width=6)
        self.action, _ = self._field(editor, "Action", "BUY", 0, 6, values=("BUY", "SELL"), width=6)
        self.ratio, _ = self._field(editor, "Ratio", "1", 0, 8, width=5)
        self.trading_class, _ = self._field(common, "Class (optional)", "", 1, 0, width=10)
        ttk.Button(common, text="Add / update leg", command=self._add_leg).grid(row=1, column=2, columnspan=2)
        ttk.Button(common, text="Edit selected leg", command=self._edit_leg).grid(row=1, column=4, columnspan=2)
        ttk.Button(common, text="Remove selected leg", command=self._remove_leg).grid(row=1, column=6, columnspan=2)
        self.template_button = ttk.Button(common, text="Spread templates...", command=self._open_builder)
        self.template_button.grid(row=1, column=8, padx=6)
        self.leg_tree = self._table(ticket, (
            ("action", "Action", 65), ("ratio", "Ratio", 55), ("symbol", "Stock", 85),
            ("expiration", "Expiration", 110), ("strike", "Strike", 80), ("right", "Call / Put", 90),
            ("currency", "Currency", 75), ("multiplier", "Multiplier", 80), ("class", "Trading class", 100),
        ), 3)
        self.leg_tree.bind("<Double-1>", lambda event: self._edit_leg())
        limit = ttk.Frame(ticket)
        limit.pack(fill="x", pady=(5, 0))
        self.quantity, _ = self._field(limit, "Combo quantity", "1", 0, 0, width=7)
        self.net, _ = self._field(limit, "Net", "DEBIT", 0, 2, values=("DEBIT", "CREDIT"), width=8)
        self.limit, _ = self._field(limit, "Limit / share", "", 0, 4, width=9)
        self.tif, _ = self._field(limit, "TIF", "DAY", 0, 6, values=("DAY", "GTC"), width=6)
        self.submit_button = ttk.Button(limit, text="Review & submit LIVE combo", command=self._review, state="disabled")
        self.submit_button.grid(row=0, column=8, padx=10)
        pricing = ttk.Frame(ticket)
        pricing.pack(fill="x", pady=(5, 0))
        self.mid_button = ttk.Button(pricing, text="Use mid", command=self._use_mid, state="disabled")
        self.mid_button.pack(side="right", anchor="n", padx=5)
        ttk.Label(pricing, textvariable=self.mid_summary, wraplength=850).pack(
            side="left", fill="x", expand=True
        )
        ttk.Label(ticket, text="2-5 same-stock option legs; leg ratio x combo quantity = contracts. "
                  "One direct-exchange BAG order; unsupported spreads are rejected, never legged separately.",
                  wraplength=1100).pack(anchor="w", pady=(4, 0))

        orders = ttk.LabelFrame(self, text="Open orders and this connection's order history", padding=6)
        orders.pack(fill="both", expand=True)
        self.order_tree = self._table(orders, (
            ("id", "Order ID", 75), ("client", "Client", 60), ("account", "Account", 100),
            ("symbol", "Stock", 75), ("action", "Action", 65), ("type", "Type", 65),
            ("quantity", "Qty", 55), ("filled", "Filled", 55), ("remaining", "Remaining", 75),
            ("limit", "IB limit", 80), ("status", "Broker status", 120), ("pending", "Pending / note", 300),
        ), 4)
        self.order_tree.bind("<<TreeviewSelect>>", self._order_selected)
        ttk.Label(orders, textvariable=self.order_details, wraplength=1100).pack(anchor="w", pady=(5, 0))
        manage = ttk.Frame(orders)
        manage.pack(fill="x", pady=(6, 0))
        self.refresh_button = ttk.Button(manage, text="Refresh open orders", command=self._refresh, state="disabled")
        self.refresh_button.pack(side="left")
        ttk.Label(manage, text="New signed IB limit:").pack(side="left", padx=(14, 4))
        self.new_price = tk.StringVar()
        ttk.Entry(manage, textvariable=self.new_price, width=10).pack(side="left")
        self.reprice_button = ttk.Button(manage, text="Update limit price", command=lambda: self._manage("reprice"),
                                        state="disabled")
        self.reprice_button.pack(side="left", padx=6)
        self.cancel_button = ttk.Button(manage, text="Cancel order", command=lambda: self._manage("cancel"),
                                       state="disabled")
        self.cancel_button.pack(side="left")
        self.resend_button = ttk.Button(manage, text="Resend canceled", command=lambda: self._manage("resend"),
                                       state="disabled")
        self.resend_button.pack(side="left", padx=6)
        ttk.Label(
            orders, text="Signed IB limit for BUY combos: + debit / - credit (SELL reverses this). "
            "Other clients' orders are view-only. A resend uses a new ID and only unfilled quantity.",
            wraplength=1100,
        ).pack(anchor="w", pady=(5, 0))
        ttk.Label(self, textvariable=self.status, wraplength=1100).pack(anchor="w", pady=(6, 0))

    def _add_leg(self):
        try:
            selection = Selection(
                self.symbol.get().strip().upper(), self.expiration.get().strip(),
                (float(self.strike.get()),), ("C" if self.right.get() == "Call" else "P",),
                self.route.get(), self.currency.get().strip().upper(),
                self.trading_class.get().strip().upper(), self.multiplier.get().strip(),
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
        self.refresh_prices()

    def _open_builder(self):
        if self.busy or self.closing:
            return
        snapshot = self.monitored_snapshot()
        if self.builder is not None and self.builder.winfo_exists():
            self.builder.refresh(snapshot)
            self.builder.lift()
        else:
            self.builder = SpreadBuilder(self, snapshot, self._apply_spread)

    def _apply_spread(self, legs: tuple[TradeLeg, ...]):
        if self.busy or self.closing:
            raise ValueError("Wait for the current trading action before replacing draft legs.")
        self.legs = list(legs)
        self.editing_leg = None
        first = legs[0].key
        for name in ("symbol", "currency", "multiplier", "trading_class"):
            getattr(self, name).set(getattr(first, name))
        self._show_legs()
        self.status.set("Spread loaded into draft ticket. Set quantity/limit, then review. No order submitted.")

    def refresh_prices(self):
        snapshot = self.monitored_snapshot()
        self.current_estimate = estimate_spread(self.legs, snapshot)
        self.mid_summary.set(estimate_text(self.legs, snapshot))
        if self.builder is not None and self.builder.winfo_exists():
            self.builder.refresh(snapshot)
        self._controls()

    def _use_mid(self):
        if self.busy or self.closing:
            return
        self.refresh_prices()
        if self.current_estimate is None:
            messagebox.showerror("Mid unavailable", "Every leg needs valid monitored bid/ask.", parent=self)
            return
        mid = self.current_estimate.mid
        self.limit.set(format(abs(mid), "f"))
        self.net.set("CREDIT" if mid < 0 else "DEBIT")
        self.status.set("Indicative mid copied to draft limit. Check exchange price increments before review.")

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
            settings = replace(settings, client_id=client_id, port=int(self.port.get()))
            settings.validate()
        except ValueError as exc:
            messagebox.showerror("Trading connection", str(exc), parent=self)
            return
        previous = self.broker
        self.broker = TradingBroker(self.emit)
        broker = self.broker
        self.cancel_event = threading.Event()
        self.records.clear()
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
            selected = self._selected_record()
            if selected is None:
                raise ValueError("Select an order first.")
            record = self.broker.get_order(selected.key)
            limit = None if operation == "cancel" else price_value(self.new_price.get())
            if operation == "resend" and limit == Decimal(str(record.order.lmtPrice)):
                raise ValueError("Enter an updated limit price before resending.")
        except ValueError as exc:
            messagebox.showerror("Cannot manage order", str(exc), parent=self)
            return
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

    def _controls(self):
        available = self.connected and not self.busy and not self.closing
        self.template_button.configure(state="normal" if not self.busy and not self.closing else "disabled")
        self.mid_button.configure(state="normal" if self.current_estimate is not None
                                  and not self.busy and not self.closing else "disabled")
        self.connect_button.configure(state="normal" if not self.busy and not self.connected else "disabled")
        for button in (self.disconnect_button, self.submit_button, self.refresh_button):
            button.configure(state="normal" if available else "disabled")
        record = self._selected_record()
        own = available and record is not None and self.broker is not None \
            and record.client_id == self.broker.clientId and not record.pending
        self.reprice_button.configure(state="normal" if own and record.status in ACTIVE
                                      and record.order.orderType == "LMT" else "disabled")
        self.cancel_button.configure(state="normal" if own and record.status in ACTIVE else "disabled")
        self.resend_button.configure(state="normal" if own and record.status in CANCELED
                                     and record.fill_known and record.contract.secType == "BAG"
                                     and record.order.orderType == "LMT"
                                     and record.order.totalQuantity > record.filled else "disabled")

    def _show_order(self, record):
        identity = f"{record.client_id}:{record.order_id}"
        previous = self.records.get(identity)
        self.records[identity] = record
        values = (
            record.order_id, record.client_id, record.order.account, record.contract.symbol,
            record.order.action, record.order.orderType, record.order.totalQuantity, record.filled,
            record.remaining, record.order.lmtPrice,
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
        self._controls()

    def _poll(self):
        for _ in range(500):
            try:
                kind, payload = self.events.get_nowait()
            except queue.Empty:
                break
            if kind == "order":
                self._show_order(payload)
            elif kind == "accounts":
                self.account_box.configure(values=payload)
                self.account.set(payload[0] if payload else "")
            elif kind == "disconnected":
                self.connected = False
                self.status.set("Trading disconnected. Orders may still be working at IB; reconnect and refresh.")
            elif kind == "log":
                self.status.set(str(payload))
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
                elif operation == "prepare":
                    if messagebox.askyesno("Confirm LIVE combo order", result.summary() + "\n\nSubmit this order?",
                                           parent=self, default="no", icon="warning"):
                        self._run("submit", lambda p=result: self.broker.submit(p))
                    else:
                        self.broker.discard(result)
                        self.status.set("Submission declined. No order was placed.")
                else:
                    record = self.records.get(f"{self.broker.clientId}:{result}") \
                        if self.broker is not None and operation in ("submit", "resend") else None
                    if record is not None and record.status == "Rejected":
                        self.status.set(f"Order {record.order_id}: Rejected. {record.note}")
                    else:
                        self.status.set(f"{operation.capitalize()} request sent. Wait for broker acknowledgment; "
                                        "a request is not a confirmed fill or cancellation.")
            self._controls()
        now = time.monotonic()
        if not self.closing and now >= self.next_price_refresh:
            self.refresh_prices()
            self.next_price_refresh = now + 1
        if not self.closed:
            self.winfo_toplevel().after(100, self._poll)

    def close(self):
        self.closing = True
        if self.builder is not None and self.builder.winfo_exists():
            self.builder.destroy()
        self.cancel_event.set()
        worker, broker = self.worker, self.broker

        def finish():
            try:
                if worker is not None and worker.is_alive():
                    worker.join()
                if broker is not None:
                    broker.close()
            finally:
                self.closed = True

        threading.Thread(target=finish, name="trading-close", daemon=True).start()
