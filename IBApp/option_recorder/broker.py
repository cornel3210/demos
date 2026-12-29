from __future__ import annotations

import math
import threading
import time
import traceback
from copy import copy
from dataclasses import dataclass, replace
from typing import Callable

from ibapi.client import EClient
from ibapi.contract import Contract
from ibapi.wrapper import EWrapper

from .core import MARKET_TYPES, OptionKey, Quote, Selection, Settings, StrikeQuery, timestamp, utc_now
from .market_data import HistoricalFallback, recording_market_type
from .subscription_budget import SubscriptionBudget


def finite_value(value: float | None, *, nonnegative: bool = False) -> float | None:
    if value is None or not math.isfinite(value) or abs(value) > 1e100 or (nonnegative and value < 0):
        return None
    return value


@dataclass
class StockQuote:
    bid: float | None = None
    ask: float | None = None
    last: float | None = None
    close: float | None = None
    data_type: str = "Unknown"
    received_at: str = ""

    @property
    def reference(self) -> tuple[float, str] | None:
        if self.last is not None and self.last > 0:
            return self.last, "last"
        if self.bid is not None and self.ask is not None and 0 < self.bid <= self.ask:
            return (self.bid + self.ask) / 2, "bid/ask mid"
        if self.close is not None and self.close > 0:
            return self.close, "previous close"
        return None


class IBProvider(EWrapper, EClient):
    """Owns the IB reader thread; UI and recorder only receive copied quotes."""

    def __init__(self, emit: Callable[[str, object], None]):
        EWrapper.__init__(self)
        EClient.__init__(self, self)
        self.emit = emit
        self.lock = threading.Lock()
        self.ready = threading.Event()
        self.quotes: dict[int, Quote] = {}
        self.details: dict[int, list[Contract]] = {}
        self.completed: dict[int, threading.Event] = {}
        self.lookup_errors: dict[int, str] = {}
        self.subscribed: set[int] = set()
        self.reader: threading.Thread | None = None
        self.manager: threading.Thread | None = None
        self.changed = threading.Event()
        self.shutdown = threading.Event()
        self.attempted: set[int] = set()
        self.feed_connected = True
        self._next_request = 1000
        self.batch_limit = 199
        self.inflight: set[int] = set()
        self.contract_cache: dict[OptionKey, Contract] = {}
        self.request_lock = threading.Lock()
        self.request_gap = .05
        self.last_request_at = 0.0
        self.subscription_failure = ""
        self.market_mode = 1
        self.sent_market_mode: int | None = None
        self.history = HistoricalFallback(self)
        self.subscription_budget: SubscriptionBudget | None = None
        self.budget_role = "recorder"
        self.release_pause = 2.0
        self.option_chains: dict[int, list[tuple]] = {}
        self.stock_quotes: dict[int, StockQuote] = {}

    def shared_quotes(self):
        from .quote_pool import SharedQuotes

        return SharedQuotes(self)

    def _paced(self, operation: Callable[..., None], *args, stop: threading.Event) -> bool:
        budget = self.subscription_budget
        with budget.request_lock if budget is not None else self.request_lock:
            while True:
                if stop.is_set() or self.shutdown.is_set():
                    return False
                if not self.isConnected():
                    raise ConnectionError("TWS API is disconnected. Reconnect before sending more requests.")
                last_request = max(self.last_request_at, budget.last_request_at) if budget else self.last_request_at
                delay = last_request + self.request_gap - time.monotonic()
                if delay <= 0:
                    break
                self.shutdown.wait(min(delay, .05))
            operation(*args)
            self.last_request_at = time.monotonic()
            if budget is not None:
                budget.last_request_at = self.last_request_at
            return True

    def nextValidId(self, orderId: int) -> None:
        self.ready.set()

    def connectionClosed(self) -> None:
        self.feed_connected = False
        if not self.shutdown.is_set():
            self.subscription_failure = "TWS API connection closed. Reconnect before sending more requests."
            self.changed.set()
            self.emit("log", self.subscription_failure)

    def _read_messages(self) -> None:
        try:
            self.run()
        except Exception as exc:
            self.feed_connected = False
            self.subscription_failure = f"IB message-reader failed: {type(exc).__name__}: {exc}"
            self.changed.set()
            self.emit("log", f"{self.subscription_failure}\n{traceback.format_exc()}")

    def error(self, reqId: int, errorCode: int, errorString: str,
              advancedOrderRejectJson: str = "") -> None:
        message = f"IB {errorCode} (request {reqId}): {errorString}"
        if errorCode == 504:
            self.feed_connected = False
            self.subscription_failure = message + " Reconnect before sending more requests."
            self.changed.set()
        elif errorCode == 1100:
            self.feed_connected = False
        elif errorCode in (1101, 1102):
            self.feed_connected = True
            if errorCode == 1101:
                self.emit("fatal", message + " Subscriptions lost; stop and restart recording.")
        if errorCode not in (2104, 2106, 2107, 2108, 2158):
            with self.lock:
                self.history.fail(reqId, message)
                if reqId in self.quotes:
                    self.quotes[reqId].error = message
                complete = self.completed.get(reqId)
                if complete is not None:
                    self.lookup_errors[reqId] = message
                    complete.set()
        self.emit("log", message)

    def contractDetails(self, reqId: int, contractDetails) -> None:
        with self.lock:
            if reqId in self.details:
                self.details[reqId].append(contractDetails.contract)

    def contractDetailsEnd(self, reqId: int) -> None:
        with self.lock:
            event = self.completed.get(reqId)
        if event is not None:
            event.set()

    def securityDefinitionOptionParameter(self, reqId, exchange, underlyingConId,
                                         tradingClass, multiplier, expirations, strikes):
        with self.lock:
            if reqId in self.option_chains:
                self.option_chains[reqId].append(
                    (exchange, underlyingConId, tradingClass, multiplier,
                     tuple(sorted(expirations)), tuple(sorted(strikes)))
                )

    def securityDefinitionOptionParameterEnd(self, reqId):
        self.contractDetailsEnd(reqId)

    def marketDataType(self, reqId: int, marketDataType: int) -> None:
        with self.lock:
            if reqId in self.quotes:
                self.quotes[reqId].data_type = MARKET_TYPES.get(marketDataType, "Unknown")
            if reqId in self.stock_quotes:
                self.stock_quotes[reqId].data_type = MARKET_TYPES.get(marketDataType, "Unknown")

    def historicalTicksBidAsk(self, reqId: int, ticks, done: bool) -> None:
        self.history.receive(reqId, ticks, done)

    def _refresh_market_type(self, stop: threading.Event) -> None:
        desired = recording_market_type(self.market_mode, utc_now())
        if desired != self.sent_market_mode:
            if self._paced(self.reqMarketDataType, desired, stop=stop):
                self.sent_market_mode = desired
                self.emit("log", f"Requested market data: {MARKET_TYPES[desired]} "
                          "(US Eastern weekday session 09:30-16:00; holidays not modeled).")

    def tickPrice(self, reqId: int, tickType: int, price: float, attrib) -> None:
        field = {
            1: "bid", 2: "ask", 4: "last", 9: "close",
            66: "bid", 67: "ask", 68: "last", 75: "close",
        }.get(tickType)
        if field is None:
            return
        with self.lock:
            stock = self.stock_quotes.get(reqId)
            if stock is not None:
                setattr(stock, field, finite_value(price, nonnegative=True))
                stock.received_at = timestamp(utc_now())
            quote = self.quotes.get(reqId)
            if quote is not None:
                setattr(quote, field, finite_value(price, nonnegative=True))
                setattr(quote, field + "_at", timestamp(utc_now()))

    def tickOptionComputation(self, reqId: int, tickType: int, tickAttrib: int | None,
                              impliedVol: float | None, delta: float | None, optPrice: float | None,
                              pvDividend: float | None, gamma: float | None, vega: float | None,
                              theta: float | None, undPrice: float | None) -> None:
        if tickType not in (13, 83):  # Model Greeks only; never mix bid/ask/model values.
            return
        with self.lock:
            quote = self.quotes.get(reqId)
            if quote is None:
                return
            quote.implied_volatility = finite_value(impliedVol, nonnegative=True)
            quote.delta = finite_value(delta) if delta is not None and -1 <= delta <= 1 else None
            quote.gamma = finite_value(gamma) if gamma != -2 else None
            quote.vega = finite_value(vega) if vega != -2 else None
            quote.theta = finite_value(theta) if theta != -2 else None
            quote.model_price = finite_value(optPrice, nonnegative=True)
            quote.underlying_price = finite_value(undPrice, nonnegative=True)
            quote.greeks_at = timestamp(utc_now())

    def open(self, settings: Settings, stop: threading.Event) -> None:
        self.request_gap = settings.request_spacing_seconds
        self.emit("log", f"Connecting to {settings.host}:{settings.port}, client {settings.client_id}...")
        self.connect(settings.host, settings.port, settings.client_id)
        self.reader = threading.Thread(target=self._read_messages, name="ib-reader", daemon=True)
        self.reader.start()
        deadline = time.monotonic() + 15
        while not self.ready.wait(0.1):
            if stop.is_set():
                return
            if self.subscription_failure:
                raise ConnectionError(self.subscription_failure)
            if time.monotonic() > deadline:
                raise TimeoutError("TWS handshake timed out. Check API socket settings and client ID.")

    def start(self, settings: Settings, stop: threading.Event) -> None:
        settings.validate()
        self.batch_limit = settings.batch_size
        self.release_pause = settings.batch_pause_seconds
        if self.subscription_budget is not None and self.budget_role == "recorder":
            self.subscription_budget.reserve_recorder(settings.batch_size, settings.client_id)
        self.open(settings, stop)
        if stop.is_set():
            return
        self.market_mode = settings.market_data_type
        self.history.GRACE = min(2.0, settings.batch_collect_seconds / 2)
        self._refresh_market_type(stop)
        self.update_selections(settings.selections)
        self.manager = threading.Thread(
            target=self._manage_subscriptions, args=(stop,), name="ib-subscriptions", daemon=True
        )
        self.manager.start()

    def discover_options(self, query: StrikeQuery, cancel: threading.Event,
                         timeout: float = 30) -> list[OptionKey]:
        query.validate()
        deadline = time.monotonic() + timeout
        while not self.ready.wait(0.1):
            if cancel.is_set() or self.shutdown.is_set():
                raise InterruptedError("Strike lookup cancelled.")
            if self.subscription_failure:
                raise ConnectionError(self.subscription_failure)
            if time.monotonic() >= deadline:
                raise TimeoutError("Wait for the TWS connection, then load strikes again.")
        if cancel.is_set() or self.shutdown.is_set() or not self.isConnected():
            raise ConnectionError("TWS is not connected. Check connection settings.")
        event = threading.Event()
        with self.lock:
            req_id = self._next_request
            self._next_request += 1
            self.details[req_id] = []
            self.completed[req_id] = event
        contract = Contract()
        contract.symbol = query.symbol
        contract.secType = "OPT"
        contract.lastTradeDateOrContractMonth = query.expiration.replace("-", "")
        contract.exchange = query.exchange
        contract.currency = query.currency
        contract.multiplier = query.multiplier
        if query.trading_class:
            contract.tradingClass = query.trading_class
        try:
            if not self._paced(self.reqContractDetails, req_id, contract, stop=cancel):
                raise InterruptedError("Strike lookup cancelled.")
            while not event.wait(0.1):
                if cancel.is_set() or self.shutdown.is_set():
                    raise InterruptedError("Strike lookup cancelled.")
                if not self.isConnected():
                    raise ConnectionError("TWS disconnected while loading strikes.")
                if time.monotonic() >= deadline:
                    raise TimeoutError("Strike lookup timed out; try a trading class in Connection & settings.")
            if cancel.is_set() or self.shutdown.is_set():
                raise InterruptedError("Strike lookup cancelled.")
            with self.lock:
                error = self.lookup_errors.get(req_id)
                matches = list(self.details[req_id])
            if error:
                raise ValueError(error)
            contracts: dict[tuple[float, str], set[int]] = {}
            for match in matches:
                if (match.right in ("C", "P") and query.minimum <= match.strike <= query.maximum
                        and match.lastTradeDateOrContractMonth[:8] == contract.lastTradeDateOrContractMonth):
                    contracts.setdefault((match.strike, match.right), set()).add(match.conId)
            if any(len(ids) > 1 for ids in contracts.values()):
                raise ValueError(
                    "Multiple option contracts share a strike and side. Set a trading class "
                    "and multiplier in Connection & settings, then load again."
                )
            return [
                replace(query.template.contracts()[0], strike=strike, right=right)
                for strike, right in sorted(contracts)
            ]
        finally:
            with self.lock:
                self.details.pop(req_id, None)
                self.completed.pop(req_id, None)
                self.lookup_errors.pop(req_id, None)

    def update_selections(self, selections: list[Selection]) -> None:
        keys = [key for selection in selections for key in selection.contracts()]
        if len(keys) > self.batch_limit:
            raise ValueError(f"Active batch exceeds its {self.batch_limit}-contract subscription limit.")
        desired = set(keys)
        with self.lock:
            for req_id, quote in list(self.quotes.items()):
                if quote.key not in desired:
                    del self.quotes[req_id]
            existing = {quote.key for quote in self.quotes.values()}
            for key in keys:
                if key not in existing:
                    req_id = self._next_request
                    self._next_request += 1
                    self.quotes[req_id] = Quote(key)
                    existing.add(key)
            self.history.prune()
        self.changed.set()

    def _manage_subscriptions(self, stop: threading.Event) -> None:
        try:
            while not stop.is_set() and not self.shutdown.is_set():
                self.changed.wait(0.1)
                self.changed.clear()
                if self.subscription_failure:
                    raise ConnectionError(self.subscription_failure)
                self._refresh_market_type(stop)
                with self.lock:
                    removed = self.subscribed - self.quotes.keys()
                    pending = [
                        (req_id, quote.key) for req_id, quote in self.quotes.items()
                        if req_id not in self.attempted
                    ]
                    self.attempted.intersection_update(self.quotes)
                for req_id in removed:
                    if not self._paced(self.cancelMktData, req_id, stop=stop):
                        return
                    with self.lock:
                        self.subscribed.discard(req_id)
                    if self.subscription_budget is not None:
                        self.subscription_budget.release(self, req_id, self.release_pause)
                for req_id, key in pending:
                    if stop.is_set() or self.shutdown.is_set():
                        return
                    self._subscribe(req_id, key, stop)
                if removed or pending:
                    with self.lock:
                        count = len(self.subscribed)
                    self.emit("log", f"Watchlist reconciled: {count} active option subscriptions.")
                self.history.poll(stop)
        except Exception as exc:
            self.subscription_failure = f"Subscription update failed: {type(exc).__name__}: {exc}"
            self.emit("log", self.subscription_failure)

    def reconciled(self) -> bool:
        if self.subscription_failure:
            raise RuntimeError(self.subscription_failure)
        with self.lock:
            return (
                not self.inflight and self.subscribed.issubset(self.quotes)
                and all(req_id in self.subscribed or quote.error
                        for req_id, quote in self.quotes.items())
            )

    def _subscribe(self, req_id: int, key: OptionKey, stop: threading.Event) -> None:
        event = threading.Event()
        with self.lock:
            quote = self.quotes.get(req_id)
            if quote is None:
                return
            self.inflight.add(req_id)
            self.attempted.add(req_id)
            self.details[req_id] = []
            self.completed[req_id] = event
            cached = self.contract_cache.get(key)
        try:
            if cached is None:
                contract = Contract()
                contract.symbol = key.symbol
                contract.secType = "OPT"
                contract.lastTradeDateOrContractMonth = key.expiration.replace("-", "")
                contract.strike = key.strike
                contract.right = key.right
                contract.exchange = key.exchange
                contract.currency = key.currency
                contract.multiplier = key.multiplier
                if key.trading_class:
                    contract.tradingClass = key.trading_class
                if not self._paced(self.reqContractDetails, req_id, contract, stop=stop):
                    return
                deadline = time.monotonic() + 12
                while not event.wait(0.1):
                    with self.lock:
                        removed = req_id not in self.quotes
                    if stop.is_set() or self.shutdown.is_set() or removed:
                        return
                    if time.monotonic() > deadline:
                        break
            with self.lock:
                if req_id not in self.quotes or stop.is_set() or self.shutdown.is_set():
                    return
                matches = [cached] if cached is not None else self.details[req_id]
                if cached is None:
                    if not event.is_set():
                        quote.error = "Contract lookup timed out; the next rotation will retry."
                    elif not quote.error and len(matches) != 1:
                        quote.error = (
                            f"Expected one contract, found {len(matches)}. "
                            "Check expiration, trading class and multiplier."
                        )
                if not quote.error:
                    resolved = copy(matches[0])
                    resolved.exchange = key.exchange
                    quote.con_id = resolved.conId
                    quote.local_symbol = resolved.localSymbol
                    self.contract_cache[key] = resolved
                error = quote.error
            if error:
                self.emit("log", f"{key.label}: {error}")
                return
            self._refresh_market_type(stop)
            budget = self.subscription_budget
            if budget is not None:
                identity = (self.host, self.port, resolved.conId, key.symbol, key.expiration,
                            key.strike, key.right, key.exchange, key.currency, key.multiplier)
                while not budget.acquire_option(self, req_id, self.budget_role, identity):
                    with self.lock:
                        removed = req_id not in self.quotes
                    if removed or stop.is_set() or self.shutdown.is_set():
                        return
                    self.shutdown.wait(.05)
            if not self._paced(self.reqMktData, req_id, resolved, "", False, False, [], stop=stop):
                if budget is not None:
                    budget.release(self, req_id, self.release_pause)
                return
            with self.lock:
                self.subscribed.add(req_id)
                self.history.started[req_id] = time.monotonic()
        finally:
            with self.lock:
                self.inflight.discard(req_id)
                self.details.pop(req_id, None)
                self.completed.pop(req_id, None)
                self.lookup_errors.pop(req_id, None)

    def snapshot(self) -> tuple[list[Quote], bool]:
        with self.lock:
            return ([self.history.quote(req_id, quote) for req_id, quote in self.quotes.items()],
                    self.isConnected() and self.feed_connected)

    def close(self) -> None:
        self.shutdown.set()
        self.changed.set()
        if self.manager is not None and self.manager is not threading.current_thread():
            self.manager.join(timeout=3)
        if self.isConnected():
            self.disconnect()
        with self.lock:
            self.subscribed.clear()
        if self.reader is not None and self.reader is not threading.current_thread():
            self.reader.join(timeout=3)
        if self.subscription_budget is not None:
            self.subscription_budget.disconnect(self, self.budget_role)
