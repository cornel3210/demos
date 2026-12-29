from __future__ import annotations

import os
import queue
import re
import threading
import tkinter as tk
from dataclasses import replace
from datetime import datetime
from tkinter import filedialog, messagebox, ttk

from .core import (
    RecordingSession, Selection, Settings, StrikeQuery, load_settings,
    save_settings, selection_identity, selections_from_checks, utc_now,
)
from .spreads import MonitoredSnapshot, PriceBook
from .market_data import RECORDING_MODES, historical_quote_time
from .subscription_budget import SubscriptionBudget


def quote_details(row: dict) -> str:
    parts = []
    historical = historical_quote_time(row["data_type"])
    if historical is not None:
        parts.append(f"Historical bid/ask quote time: {historical.isoformat()}; not a live quote. "
                     "bid_at/ask_at record retrieval receipt time.")
    if row["status"] == "DISCONNECTED":
        parts.append("Disconnected: any displayed values are retained from earlier updates.")
    if row["error"]:
        parts.append(str(row["error"]))
    prices = [name for name in ("bid", "ask", "last", "close") if row[name] is not None]
    if prices == ["close"]:
        received = f" (received {row['close_at']})" if row["close_at"] else ""
        parts.append(f"Only previous close received: {row['close']:g}{received}. No bid, ask or last trade yet.")
    elif not prices:
        parts.append("No bid, ask, last trade or previous close received.")
    else:
        parts.append("Prices received: " + ", ".join(prices) + ".")
    greek_fields = {
        "implied_volatility": "IV", "delta": "delta", "gamma": "gamma", "vega": "vega", "theta": "theta",
    }
    missing = [label for name, label in greek_fields.items() if row[name] is None]
    if len(missing) == len(greek_fields):
        parts.append("No model IV or Greeks received.")
    elif missing:
        parts.append("Missing model values: " + ", ".join(missing) + ".")
    else:
        parts.append("All model IV/Greeks received; check update timestamps for freshness.")
    if missing and not row["error"] and row["status"] != "DISCONNECTED":
        parts.append(
            "Check IB's data type and option/underlying market-data permissions; "
            "availability can vary outside market hours."
        )
        if row["data_type"] == "Live":
            parts.append(
                "Automatic mode requests Frozen outside the weekday 09:30-16:00 US Eastern session. "
                "Missing bid/ask is eligible for paced historical recovery; permissions and availability apply."
            )
    return " ".join(parts)


class Application:
    def __init__(self, root: tk.Tk):
        self.root = root
        root.title("IB Options Recorder")
        root.geometry("1250x900")
        root.minsize(1000, 750)
        self.events: queue.Queue = queue.Queue()
        self.session: RecordingSession | None = None
        self.closing = False
        self.applying = False
        self.editing: tuple[str, ...] | None = None
        self.groups: list[list[Selection]] = []
        self.loaded_query: StrikeQuery | None = None
        self.choices: dict[tuple[float, str], tk.BooleanVar] = {}
        self.check_widgets: list[ttk.Checkbutton] = []
        self.choice_memory: dict[tuple[float, str], bool] = {}
        self.memory_identity: tuple[str, ...] | None = None
        self.discovery_thread: threading.Thread | None = None
        self.discovery_stop = threading.Event()
        self.loading = False
        self.quote_rows: dict[str, dict] = {}
        self.quote_detail = tk.StringVar(value="Select an option row to see which data has arrived.")
        self.batch_status = tk.StringVar(value="Batch rotation stopped.")
        self.current_request = tk.StringVar(value="Current request: none (recording stopped).")
        self.price_book = PriceBook()
        self.subscription_budget = SubscriptionBudget()
        try:
            self.settings = load_settings()
        except (ValueError, TypeError, KeyError, OSError) as exc:
            messagebox.showerror("Settings could not be loaded",
                                 f"{exc}\n\nDefaults are shown. Existing settings have not been overwritten.")
            self.settings = Settings()
        self.selections = list(self.settings.selections)
        self.status = tk.StringVar(value="Stopped")
        self.picker_status = tk.StringVar(value="Enter a stock, expiration and strike range, then load strikes.")
        self._build()
        self._refresh_selections()
        for variable in (self.symbol, self.expiration, self.minimum, self.maximum,
                         self.exchange, self.currency, self.trading_class, self.multiplier):
            variable.trace_add("write", self._invalidate_picker)
        root.protocol("WM_DELETE_WINDOW", self._close)
        root.after(100, self._drain)

    def emit(self, kind: str, payload: object) -> None:
        self.events.put((kind, payload))

    def _entry(self, parent, label, value, row, column=0, width=15, numeric=False):
        ttk.Label(parent, text=label).grid(row=row, column=column, sticky="w", padx=5, pady=4)
        variable = tk.StringVar(value=str(value))
        options = {}
        if numeric:
            options = {"validate": "key", "validatecommand": (
                self.root.register(lambda text: re.fullmatch(r"\d*\.?\d*", text) is not None), "%P"
            )}
        ttk.Entry(parent, textvariable=variable, width=width, **options).grid(
            row=row, column=column + 1, sticky="ew", padx=5, pady=4
        )
        return variable

    def _build(self) -> None:
        outer = ttk.Frame(self.root, padding=12)
        outer.pack(fill="both", expand=True)
        ttk.Label(outer, text="Options recorder", font=("Segoe UI", 20, "bold")).pack(anchor="w")
        ttk.Label(outer, text="Choose contracts below. Save changes at any time without stopping recording.").pack(
            anchor="w", pady=(2, 10)
        )
        self.notebook = ttk.Notebook(outer)
        self.notebook.pack(fill="both", expand=True)
        setup = ttk.Frame(self.notebook, padding=10)
        dashboard = ttk.Frame(self.notebook, padding=10)
        connection_tab = ttk.Frame(self.notebook, padding=10)
        self.notebook.add(setup, text="Stocks & strikes")
        self.notebook.add(dashboard, text="Live values & activity")
        self.notebook.add(connection_tab, text="Connection & settings")

        inputs = ttk.LabelFrame(setup, text="1. Choose stock, expiration and strike range", padding=8)
        inputs.pack(fill="x")
        self.symbol = self._entry(inputs, "Stock symbol", "", 0, width=12)
        self.expiration = self._entry(inputs, "Expiration (YYYY-MM-DD)", "", 0, 2, width=14)
        self.minimum = self._entry(inputs, "Minimum strike", "", 1, width=12, numeric=True)
        self.maximum = self._entry(inputs, "Maximum strike", "", 1, 2, width=14, numeric=True)
        self.load_button = ttk.Button(inputs, text="Load available strikes", command=self._load_strikes)
        self.load_button.grid(row=1, column=4, padx=16)

        picker = ttk.LabelFrame(setup, text="2. Check calls, puts, or both for each strike", padding=8)
        picker.pack(fill="both", expand=True, pady=10)
        tools = ttk.Frame(picker)
        tools.pack(fill="x")
        for label, rights in (("Both for all", ("C", "P")), ("Calls only", ("C",)),
                              ("Puts only", ("P",)), ("Clear all", ())):
            ttk.Button(tools, text=label, command=lambda r=rights: self._select_types(r)).pack(
                side="left", padx=(0, 6)
            )
        scroll = ttk.Frame(picker)
        scroll.pack(fill="both", expand=True, pady=6)
        canvas = tk.Canvas(scroll, height=180, highlightthickness=0)
        scrollbar = ttk.Scrollbar(scroll, orient="vertical", command=canvas.yview)
        canvas.configure(yscrollcommand=scrollbar.set)
        canvas.pack(side="left", fill="both", expand=True)
        scrollbar.pack(side="right", fill="y")
        self.check_frame = ttk.Frame(canvas)
        window = canvas.create_window((0, 0), window=self.check_frame, anchor="nw")
        self.check_frame.bind("<Configure>", lambda event: canvas.configure(scrollregion=canvas.bbox("all")))
        canvas.bind("<Configure>", lambda event: canvas.itemconfigure(window, width=event.width))

        def wheel(event):
            canvas.yview_scroll(-int(event.delta / 120), "units")
            return "break"

        self.picker_canvas = canvas
        canvas.bind("<MouseWheel>", wheel)
        self._picker_wheel = wheel
        ttk.Label(picker, textvariable=self.picker_status, wraplength=950).pack(anchor="w")
        row = ttk.Frame(picker)
        row.pack(fill="x", pady=(8, 0))
        self.save_selection_button = ttk.Button(
            row, text="Save stock / expiration", command=self._save_selection, state="disabled"
        )
        self.save_selection_button.pack(side="left")
        ttk.Button(row, text="New selection / clear editor", command=self._clear).pack(side="left", padx=8)
        ttk.Label(
            picker, text="Saving replaces this stock/expiration with exactly the checked contracts in the displayed range."
        ).pack(anchor="w", pady=(6, 0))

        saved = ttk.LabelFrame(setup, text="3. Saved stock / expiration sets", padding=8)
        saved.pack(fill="both", expand=True)
        self.selection_tree = self._tree(saved, (
            ("symbol", "Stock", 85), ("expiration", "Expiration", 110),
            ("calls", "Call strikes", 245), ("puts", "Put strikes", 245),
            ("exchange", "Exchange", 80), ("trading_class", "Trading class", 90),
        ), height=4)
        self.selection_tree.bind("<Double-1>", lambda event: self._edit())
        actions = ttk.Frame(saved)
        actions.pack(fill="x", pady=(6, 0))
        ttk.Button(actions, text="Edit selected", command=self._edit).pack(side="left")
        ttk.Button(actions, text="Remove selected", command=self._remove).pack(side="left", padx=8)
        self.count = ttk.Label(actions)
        self.count.pack(side="right")

        connection = ttk.LabelFrame(connection_tab, text="TWS / IB Gateway and recording", padding=10)
        connection.pack(fill="x")
        self.host = self._entry(connection, "Host", self.settings.host, 0)
        self.port = self._entry(connection, "Port", self.settings.port, 0, 2, 8)
        self.client = self._entry(connection, "Client ID", self.settings.client_id, 0, 4, 8)
        self.interval = self._entry(connection, "Record every (seconds)", self.settings.interval_seconds, 1)
        ttk.Label(connection, text="Data type").grid(row=1, column=2, sticky="w", padx=5)
        self.data_type = tk.StringVar(value=RECORDING_MODES.get(
            self.settings.market_data_type, RECORDING_MODES[1]
        ))
        ttk.Combobox(connection, textvariable=self.data_type, values=list(RECORDING_MODES.values()),
                     state="readonly", width=30).grid(row=1, column=3, padx=5)
        self.output = self._entry(connection, "CSV folder", self.settings.output_directory, 2, width=45)
        ttk.Button(connection, text="Browse...", command=self._browse).grid(row=2, column=2, padx=5)
        ttk.Button(connection, text="Open folder", command=self._open_folder).grid(row=2, column=3, padx=5)
        ttk.Label(
            connection,
            text="Typical ports: TWS paper 7497 / live 7496; Gateway paper 4002 / live 4001. No orders are placed.",
        ).grid(row=3, column=0, columnspan=6, sticky="w", padx=5, pady=(7, 0))
        batching = ttk.LabelFrame(connection_tab, text="Subscription pages and pacing", padding=10)
        batching.pack(fill="x", pady=(10, 0))
        self.batch_size = self._entry(batching, "Contracts per page (1-199)", self.settings.batch_size, 0)
        self.batch_collect = self._entry(
            batching, "Collection window (seconds)", self.settings.batch_collect_seconds, 0, 2
        )
        self.batch_pause = self._entry(
            batching, "Pause after unsubscribe (seconds)", self.settings.batch_pause_seconds, 1
        )
        self.request_spacing = self._entry(
            batching, "IB request spacing (seconds)", self.settings.request_spacing_seconds, 1, 2
        )
        self.batch_setup_timeout = self._entry(
            batching, "Batch setup timeout (seconds)", self.settings.batch_setup_timeout_seconds, 2
        )
        ttk.Label(
            batching,
            text="Calls and puts each count as one subscription. Each stock/expiration is paged below 200.\n"
                 "Subscribe -> collect/record -> unsubscribe -> pause -> next page. "
                 "Record interval applies only while a page is active; a full rotation takes longer.",
            wraplength=1000,
        ).grid(row=3, column=0, columnspan=4, sticky="w", padx=5, pady=(5, 0))
        advanced = ttk.LabelFrame(connection_tab, text="Advanced option contract filters", padding=10)
        advanced.pack(fill="x", pady=12)
        self.exchange = self._entry(advanced, "Exchange", "SMART", 0)
        self.currency = self._entry(advanced, "Currency", "USD", 0, 2)
        self.trading_class = self._entry(advanced, "Trading class (optional)", "", 1)
        self.multiplier = self._entry(advanced, "Multiplier", "100", 1, 2)
        ttk.Label(
            connection_tab,
            text="TWS/Gateway must be connected to load listed strikes. No artificial strike increments are generated.\n"
                 "Connection, recording interval, batch settings, data type and CSV folder changes require stopping first.\n"
                 "Auto: Live weekdays 09:30-16:00 US Eastern, Frozen otherwise; missing bid/ask uses paced history.",
        ).pack(anchor="w")
        self.save_button = ttk.Button(connection_tab, text="Save connection / recording settings", command=self._save)
        self.save_button.pack(anchor="w", pady=12)

        ttk.Label(dashboard, textvariable=self.batch_status, wraplength=1000).pack(
            anchor="w", fill="x", pady=(0, 8)
        )
        self.quote_tree = self._tree(dashboard, (
            ("contract", "Contract", 225), ("status", "Status", 150), ("data_type", "Data", 100),
            ("bid", "Bid", 65), ("ask", "Ask", 65), ("last", "Last", 65), ("close", "Prev. close", 85),
            ("implied_volatility", "IV", 65), ("delta", "Delta", 65),
            ("gamma", "Gamma", 65), ("vega", "Vega", 65),
            ("model_price", "Model price", 90), ("underlying_price", "Underlying", 90),
            ("theta", "Theta", 65), ("greeks_at", "Greeks updated (UTC)", 220), ("error", "Error", 350),
        ), height=12)
        self.quote_tree.bind("<<TreeviewSelect>>", self._quote_selected)
        ttk.Label(dashboard, textvariable=self.quote_detail, wraplength=950).pack(
            anchor="w", fill="x", pady=(8, 0)
        )
        ttk.Label(
            dashboard,
            text="PARTIAL = some price data received, but model IV/Greeks are incomplete. "
                 "Previous close is not a live quote.",
            wraplength=950,
        ).pack(anchor="w", pady=(5, 0))
        ttk.Label(dashboard, text="Activity / errors").pack(anchor="w", pady=(10, 4))
        self.log = tk.Text(dashboard, height=10, state="disabled", wrap="word")
        self.log.pack(fill="both", expand=True)
        footer = ttk.Frame(outer)
        footer.pack(side="bottom", fill="x", before=self.notebook)
        self.current_request_label = ttk.Label(
            footer, textvariable=self.current_request, font=("Segoe UI", 10, "bold"), wraplength=950
        )
        self.current_request_label.pack(anchor="w", fill="x", pady=(8, 0))
        bar = ttk.Frame(footer, padding=(0, 10, 0, 0))
        bar.pack(fill="x")
        self.start_button = ttk.Button(bar, text="Start recording", command=self._start)
        self.start_button.pack(side="left")
        self.stop_button = ttk.Button(bar, text="Stop", command=self._stop, state="disabled")
        self.stop_button.pack(side="left", padx=8)
        ttk.Label(bar, textvariable=self.status).pack(side="right")
        from .trading_ui import TradingTab

        self.trading = TradingTab(self.notebook, self._read_settings, self._monitored_snapshot,
                                  self.subscription_budget)
        self.notebook.add(self.trading, text="Trading")

    def _tree(self, parent, columns, height):
        frame = ttk.Frame(parent)
        frame.pack(fill="both", expand=True)
        tree = ttk.Treeview(frame, columns=[c[0] for c in columns], show="headings", height=height)
        for key, label, width in columns:
            tree.heading(key, text=label)
            tree.column(key, width=width, minwidth=55)
        vertical = ttk.Scrollbar(frame, orient="vertical", command=tree.yview)
        horizontal = ttk.Scrollbar(frame, orient="horizontal", command=tree.xview)
        tree.configure(yscrollcommand=vertical.set, xscrollcommand=horizontal.set)
        tree.grid(row=0, column=0, sticky="nsew")
        vertical.grid(row=0, column=1, sticky="ns")
        horizontal.grid(row=1, column=0, sticky="ew")
        frame.rowconfigure(0, weight=1)
        frame.columnconfigure(0, weight=1)
        return tree

    def _browse(self) -> None:
        directory = filedialog.askdirectory(title="Choose CSV recording folder")
        if directory:
            self.output.set(directory)

    def _open_folder(self) -> None:
        try:
            path = replace(self.settings, output_directory=self.output.get()).output_path
            path.mkdir(parents=True, exist_ok=True)
            os.startfile(path)
        except OSError as exc:
            messagebox.showerror("Could not open folder", str(exc))

    def _query(self) -> StrikeQuery:
        query = StrikeQuery(
            self.symbol.get().strip().upper(), self.expiration.get().strip(),
            float(self.minimum.get()), float(self.maximum.get()),
            self.exchange.get().strip().upper(), self.currency.get().strip().upper(),
            self.trading_class.get().strip().upper(), self.multiplier.get().strip(),
        )
        query.validate()
        return query

    def _invalidate_picker(self, *args) -> None:
        self.loaded_query = None
        for widget in self.check_widgets:
            widget.configure(state="disabled")
        self.save_selection_button.configure(state="disabled")
        self.picker_status.set("Inputs changed. Load available strikes before saving.")

    def _load_strikes(self) -> None:
        if self.loading:
            return
        try:
            query = self._query()
            settings = self._read_settings()
            if self.session is not None and self.session.stop_event.is_set():
                raise ValueError("Recording is stopping. Wait before loading strikes.")
        except ValueError as exc:
            messagebox.showerror("Check stock and range", str(exc))
            return
        self._invalidate_picker()
        self.loading = True
        self.discovery_stop = threading.Event()
        self.load_button.configure(state="disabled")
        self.start_button.configure(state="disabled")
        self.picker_status.set("Loading listed strikes from IB... Recording continues if already running.")
        active_provider = self.session.provider if self.session is not None else None
        cancel = self.discovery_stop

        def load():
            temporary = None
            options = []
            error = ""
            try:
                provider = active_provider
                if provider is None:
                    from .broker import IBProvider

                    temporary = provider = IBProvider(self.emit)
                    provider.open(settings, cancel)
                options = provider.discover_options(query, cancel)
            except Exception as exc:
                error = f"{type(exc).__name__}: {exc}"
            finally:
                if temporary is not None:
                    try:
                        temporary.close()
                    except Exception as exc:
                        error = f"{error}\nDisconnect failed: {exc}".strip()
                self.emit("chain", (query, options, error))

        self.discovery_thread = threading.Thread(target=load, name="strike-picker", daemon=True)
        self.discovery_thread.start()

    def _show_strikes(self, query: StrikeQuery, options) -> None:
        if self.memory_identity != query.identity:
            self.choice_memory.clear()
            self.memory_identity = query.identity
        for child in self.check_frame.winfo_children():
            child.destroy()
        self.choices.clear()
        self.check_widgets.clear()
        available = {(key.strike, key.right) for key in options}
        for column, label in enumerate(("Strike", "Call", "Put")):
            ttk.Label(self.check_frame, text=label, font=("Segoe UI", 10, "bold")).grid(
                row=0, column=column, sticky="w", padx=16, pady=5
            )
        for row, strike in enumerate(sorted({strike for strike, _ in available}), 1):
            label = ttk.Label(self.check_frame, text=f"{strike:g}")
            label.grid(row=row, column=0, sticky="w", padx=16, pady=3)
            label.bind("<MouseWheel>", self._picker_wheel)
            for column, right in enumerate(("C", "P"), 1):
                pair = (strike, right)
                if pair in available:
                    variable = tk.BooleanVar(value=self.choice_memory.get(pair, self.editing is None))
                    self.choices[pair] = variable
                    button = ttk.Checkbutton(
                        self.check_frame, variable=variable,
                        command=lambda p=pair, v=variable: self._checked(p, v),
                    )
                    button.grid(row=row, column=column, sticky="w", padx=16)
                    button.bind("<MouseWheel>", self._picker_wheel)
                    self.check_widgets.append(button)
                else:
                    ttk.Label(self.check_frame, text="Not listed").grid(row=row, column=column, padx=16)
        self.loaded_query = query if available else None
        self.picker_canvas.yview_moveto(0)
        self._picker_summary()
        self._picker_controls()

    def _checked(self, pair, variable) -> None:
        self.choice_memory[pair] = variable.get()
        self._picker_summary()

    def _select_types(self, rights: tuple[str, ...]) -> None:
        if self.loaded_query is None:
            return
        for pair, variable in self.choices.items():
            variable.set(pair[1] in rights)
            self.choice_memory[pair] = variable.get()
        self._picker_summary()

    def _picker_summary(self) -> None:
        count = sum(variable.get() for variable in self.choices.values())
        self.picker_status.set(
            f"{len({strike for strike, _ in self.choices})} listed strikes | {count} contracts checked. "
            "Call and Put can be selected independently."
            if self.choices else "No listed contracts found in this strike range. Adjust the inputs and load again."
        )

    def _picker_controls(self) -> None:
        self.save_selection_button.configure(
            state="normal" if self.loaded_query is not None and not self.applying and not self.loading
            and not (self.session is not None and self.session.stop_event.is_set()) else "disabled"
        )

    def _refresh_selections(self) -> None:
        self.price_book.retain(self.selections)
        grouped: dict[tuple[str, ...], list[Selection]] = {}
        for selection in self.selections:
            grouped.setdefault(selection_identity(selection), []).append(selection)
        self.groups = list(grouped.values())
        self.selection_tree.delete(*self.selection_tree.get_children())
        for index, group in enumerate(self.groups):
            first = group[0]
            strikes = {
                right: sorted({strike for selection in group if right in selection.rights
                               for strike in selection.strikes})
                for right in ("C", "P")
            }
            self.selection_tree.insert("", "end", iid=str(index), values=(
                first.symbol, first.expiration, ", ".join(f"{s:g}" for s in strikes["C"]),
                ", ".join(f"{s:g}" for s in strikes["P"]), first.exchange, first.trading_class,
            ))
        self.count.configure(text=f"{len(self.groups)} sets / "
                                  f"{sum(len(s.contracts()) for s in self.selections)} contracts")

    def _monitored_snapshot(self) -> MonitoredSnapshot:
        session = self.session
        recording = session is not None and not session.stop_event.is_set()
        if session is not None and recording:
            quotes, recording = getattr(session, "quote_source", session.provider).snapshot()
            now = utc_now()
            self.price_book.update([quote.row(now, recording) for quote in quotes], self.selections)
        return self.price_book.snapshot(self.selections, recording)

    def _save_selection(self) -> None:
        try:
            query = self._query()
            if query != self.loaded_query:
                raise ValueError("Load available strikes for these inputs before saving.")
            checked = {pair for pair, variable in self.choices.items() if variable.get()}
            if not checked:
                raise ValueError("Check at least one Call or Put, or use Remove selected to delete a set.")
            additions = selections_from_checks(query, checked)
            if any(selection_identity(s) == query.identity and query.identity != self.editing
                   for s in self.selections):
                raise ValueError("This stock/expiration is already saved. Select its row and click Edit selected.")
            selections = [s for s in self.selections if selection_identity(s) != self.editing] + additions
            settings = replace(self._read_settings(), selections=selections)
            if not self._persist(settings):
                return
            self.selections = selections
            self._refresh_selections()
            self._clear()
        except ValueError as exc:
            messagebox.showerror("Could not save strikes", str(exc))

    def _clear(self) -> None:
        self.discovery_stop.set()
        self.editing = None
        self.memory_identity = None
        self.choice_memory.clear()
        self.symbol.set("")
        self.expiration.set("")
        self.minimum.set("")
        self.maximum.set("")
        for child in self.check_frame.winfo_children():
            child.destroy()
        self.choices.clear()
        self.check_widgets.clear()
        self.loaded_query = None
        self.save_selection_button.configure(text="Save stock / expiration", state="disabled")
        self.picker_status.set("Enter a stock, expiration and strike range, then load strikes.")

    def _edit(self) -> None:
        selected = self.selection_tree.selection()
        if not selected or self.loading:
            return
        group = self.groups[int(selected[0])]
        first = group[0]
        self._clear()
        self.editing = selection_identity(first)
        for name in ("symbol", "expiration", "exchange", "currency", "trading_class", "multiplier"):
            getattr(self, name).set(getattr(first, name))
        strikes = {strike for selection in group for strike in selection.strikes}
        self.minimum.set(f"{min(strikes):g}")
        self.maximum.set(f"{max(strikes):g}")
        checked = {(key.strike, key.right) for selection in group for key in selection.contracts()}
        self.memory_identity = self.editing
        self.choice_memory = {
            (strike, right): (strike, right) in checked for strike in strikes for right in ("C", "P")
        }
        self.save_selection_button.configure(text="Save changes")
        self._load_strikes()

    def _remove(self) -> None:
        identities = {selection_identity(self.groups[int(index)][0])
                      for index in self.selection_tree.selection()}
        if not identities:
            return
        try:
            selections = [s for s in self.selections if selection_identity(s) not in identities]
            if self._persist(replace(self._read_settings(), selections=selections)):
                self.selections = selections
                self._refresh_selections()
                self._clear()
        except ValueError as exc:
            messagebox.showerror("Could not remove selection", str(exc))

    def _read_settings(self) -> Settings:
        settings = Settings(
            host=self.host.get().strip(), port=int(self.port.get()), client_id=int(self.client.get()),
            interval_seconds=float(self.interval.get()),
            market_data_type=next(k for k, v in RECORDING_MODES.items() if v == self.data_type.get()),
            output_directory=self.output.get().strip(), selections=list(self.selections),
            batch_size=int(self.batch_size.get()), batch_collect_seconds=float(self.batch_collect.get()),
            batch_pause_seconds=float(self.batch_pause.get()),
            request_spacing_seconds=float(self.request_spacing.get()),
            batch_setup_timeout_seconds=float(self.batch_setup_timeout.get()),
        )
        settings.validate()
        return settings

    def _persist(self, settings: Settings) -> bool:
        try:
            settings.validate()
            if self.applying:
                raise ValueError("Previous changes are still being applied. Try again in a moment.")
            if self.session is not None:
                if self.session.stop_event.is_set():
                    raise ValueError("Recording is stopping; wait before saving.")
                if replace(settings, selections=self.settings.selections) != self.settings:
                    raise ValueError("Stop first to change the connection, interval, data type, "
                                     "batch settings or CSV folder.")
            save_settings(settings)
            if self.session is not None:
                self.session.update_selections(settings.selections)
                self.applying = True
                self.save_button.configure(state="disabled")
                self._log("Saved; applying watchlist changes without stopping recording...")
            else:
                self._log("Configuration saved.")
            self.settings = settings
            self._picker_controls()
            return True
        except (ValueError, OSError) as exc:
            messagebox.showerror("Could not save configuration", str(exc))
            return False

    def _save(self) -> bool:
        try:
            return self._persist(self._read_settings())
        except ValueError as exc:
            messagebox.showerror("Could not save configuration", str(exc))
            return False

    def _start(self) -> None:
        if self.session is not None or self.loading or not self._save():
            return
        try:
            from .broker import IBProvider

            chain = self.trading.chain_panel.session
            if chain is not None and chain.thread.is_alive() and chain.settings.client_id == self.settings.client_id:
                raise ValueError("Recorder and active chain quotes must use different client IDs.")
            provider = IBProvider(self.emit)
            provider.subscription_budget = self.subscription_budget
            session = RecordingSession(self.settings, provider, self.emit)
            session.start()
            self.session = session
            self.quote_tree.delete(*self.quote_tree.get_children())
            self.quote_rows.clear()
            self.quote_detail.set("Waiting for IB market data...")
            self.batch_status.set("Preparing subscription pages...")
            self.current_request.set("Current request: preparing subscription pages...")
            self.start_button.configure(state="disabled")
            self.stop_button.configure(state="normal")
            self.status.set("Connecting / resolving contracts...")
        except (ValueError, ImportError) as exc:
            messagebox.showerror("Could not start recording", str(exc))

    def _stop(self) -> None:
        if self.session is not None:
            self.session.stop()
            self.save_button.configure(state="disabled")
            self.stop_button.configure(state="disabled")
            self._picker_controls()
            self.status.set("Stopping...")

    def _log(self, message: str) -> None:
        self.log.configure(state="normal")
        self.log.insert("end", f"{datetime.now():%H:%M:%S}  {message}\n")
        if int(self.log.index("end-1c").split(".")[0]) > 500:
            self.log.delete("1.0", "100.0")
        self.log.see("end")
        self.log.configure(state="disabled")

    def _quote_selected(self, event=None) -> None:
        selected = self.quote_tree.selection()
        if selected and selected[0] in self.quote_rows:
            row = self.quote_rows[selected[0]]
            label = f"{row['symbol']} {row['expiration']} {row['strike']:g} {row['right']}"
            self.quote_detail.set(f"{label}: {quote_details(row)}")
        else:
            self.quote_detail.set("Select an option row to see which data has arrived.")

    def _show_quotes(self, rows: list[dict]) -> None:
        selected = self.quote_tree.selection()
        self.quote_tree.delete(*self.quote_tree.get_children())
        self.quote_rows.clear()
        for row in rows:
            identity = repr(tuple(row[name] for name in (
                "symbol", "expiration", "strike", "right", "exchange",
                "currency", "trading_class", "multiplier",
            )))
            self.quote_rows[identity] = row
            values = {**row, "contract":
                      f"{row['symbol']} {row['expiration']} {row['strike']:g} {row['right']}"}
            self.quote_tree.insert("", "end", iid=identity, values=[
                "" if values[key] is None else f"{values[key]:.6g}"
                if isinstance(values[key], float) else values[key]
                for key in self.quote_tree["columns"]
            ])
        preferred = selected[0] if selected and selected[0] in self.quote_rows else next(
            (key for key, row in self.quote_rows.items() if row["status"] != "OK"),
            next(iter(self.quote_rows), None),
        )
        if preferred is not None:
            self.quote_tree.selection_set(preferred)
        self._quote_selected()

    def _drain(self) -> None:
        for _ in range(500):
            try:
                kind, payload = self.events.get_nowait()
            except queue.Empty:
                break
            if kind == "log":
                self._log(str(payload))
            elif kind == "chain":
                self.loading = False
                self.load_button.configure(state="normal")
                if self.session is None:
                    self.start_button.configure(state="normal")
                query, options, error = payload
                if self.closing:
                    continue
                try:
                    current = self._query()
                except ValueError:
                    current = None
                if current != query:
                    self.picker_status.set("Inputs changed during lookup. Load strikes again.")
                elif error:
                    self.picker_status.set("Could not load strikes. Check connection and inputs, then retry.")
                    self._log(error)
                    messagebox.showerror("Could not load strikes", error)
                else:
                    self._show_strikes(query, options)
            elif kind == "fatal":
                self._log("ERROR: " + str(payload))
                self._stop()
                messagebox.showerror("Recording error", str(payload))
            elif kind == "sample":
                self.price_book.update(payload, self.selections)
                self.trading.refresh_prices()
                self._show_quotes(payload)
                problems = sum(row["status"] != "OK" for row in payload)
                self.status.set(f"Saved {len(payload)} contracts at {datetime.now():%H:%M:%S}"
                                + (f" | {problems} incomplete/error" if problems else ""))
            elif kind == "batch":
                phase = payload["phase"]
                if phase == "idle":
                    self._show_quotes([])
                    self.batch_status.set("Recording idle: no contracts selected.")
                    self.current_request.set("Current request: none (recording idle).")
                else:
                    target = f"{payload['symbol']} | expiration {payload['expiration']}"
                    if phase in ("subscribing", "collecting"):
                        self.current_request.set(f"Current request: {target} | {phase}")
                    elif phase == "draining" and payload["symbol"]:
                        self.current_request.set(f"Current request: none (unsubscribing {target}).")
                    else:
                        self.current_request.set(f"Current request: none ({phase} between batches).")
                    self.batch_status.set(
                        f"Batch {payload['page']}/{payload['total']} | "
                        f"{payload['symbol']} {payload['expiration']} | "
                        f"{payload['contracts']} contracts | {phase}"
                        + (" | table shows last captured values"
                           if phase in ("draining", "pausing") else "")
                    )
                    if phase == "subscribing":
                        self._show_quotes([])
            elif kind == "updated":
                self.applying = False
                if self.session is not None and not self.session.stop_event.is_set():
                    self.save_button.configure(state="normal")
                self._picker_controls()
                self._log(f"Watchlist applied: {len(payload.contracts)} contracts; recording continues.")
            elif kind == "stopped":
                self.session = None
                self.applying = False
                self.status.set("Stopped")
                self.batch_status.set("Batch rotation stopped.")
                self.current_request.set("Current request: none (recording stopped).")
                self.start_button.configure(state="disabled" if self.loading else "normal")
                self.save_button.configure(state="normal")
                self.stop_button.configure(state="disabled")
                self._picker_controls()
                self._log("Recording stopped; CSV files flushed and closed.")
        if self.closing and self.trading.closed and self.session is None and (
            self.discovery_thread is None or not self.discovery_thread.is_alive()
        ):
            self.root.destroy()
        else:
            self.root.after(100, self._drain)

    def _close(self) -> None:
        self.closing = True
        self.discovery_stop.set()
        self.trading.close()
        self._stop()


def main() -> None:
    root = tk.Tk()
    ttk.Style(root).theme_use("vista" if "vista" in ttk.Style(root).theme_names() else "clam")
    Application(root)
    root.mainloop()
