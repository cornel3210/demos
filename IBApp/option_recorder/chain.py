from __future__ import annotations

import queue
import threading
import time
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Callable

from ibapi.contract import Contract

from .broker import IBProvider, StockQuote
from .core import BatchCycle, OptionKey, Quote, Selection, Settings, utc_now
from .subscription_budget import SubscriptionBudget
from .quote_pool import WarmQuotes, selections_for_keys


@dataclass(frozen=True)
class OptionChain:
    symbol: str
    currency: str
    trading_class: str
    multiplier: str
    expirations: tuple[str, ...]
    strikes: tuple[float, ...]

    @property
    def label(self) -> str:
        return f"{self.symbol} | {self.trading_class} | x{self.multiplier} | {self.currency}"

    def selection(self, expiration: str, strikes: tuple[float, ...]) -> Selection:
        return Selection(self.symbol, expiration, strikes, ("C", "P"), "SMART",
                         self.currency, self.trading_class, self.multiplier)


def nearby_strikes(strikes: tuple[float, ...], reference: float, wings: int = 10) -> tuple[float, ...]:
    if not strikes or not 0 < reference < 1e9 or not 0 <= wings <= 2000:
        raise ValueError("A valid stock price and a strike count between 0 and 2000 are required.")
    ordered = tuple(sorted(set(strikes)))
    center = min(range(len(ordered)), key=lambda index: abs(ordered[index] - reference))
    return ordered[max(0, center - wings):center + wings + 1]


class StockStream:
    def __init__(self, provider: IBProvider, symbol: str, currency: str):
        self.provider, self.symbol, self.currency = provider, symbol, currency
        self.request_id: int | None = None
        self.sent = False
        self.cached: StockQuote | None = None

    def start(self, stop: threading.Event) -> bool:
        if self.sent:
            return True
        provider, budget = self.provider, self.provider.subscription_budget
        if stop.is_set() or provider.shutdown.is_set():
            return False
        if self.request_id is None:
            with provider.lock:
                self.request_id = provider._next_request
                provider._next_request += 1
        req_id = self.request_id
        if budget is not None and not budget.acquire(provider, req_id, "chain"):
            return False
        with provider.lock:
            provider.stock_quotes[req_id] = StockQuote()
            provider.completed[req_id] = threading.Event()
        contract = Contract()
        contract.symbol, contract.secType = self.symbol, "STK"
        contract.exchange, contract.currency = "SMART", self.currency
        provider._refresh_market_type(stop)
        self.sent = provider._paced(provider.reqMktData, req_id, contract, "", False, False, [], stop=stop)
        if not self.sent:
            self.close()
        return self.sent

    def snapshot(self) -> tuple[StockQuote | None, str]:
        with self.provider.lock:
            quote = self.provider.stock_quotes.get(self.request_id)
            error = self.provider.lookup_errors.get(self.request_id, "")
            cached = replace(self.cached) if self.cached is not None else None
            return replace(quote) if quote is not None else cached, error

    def reference(self, stop: threading.Event, timeout: float = 12) -> StockQuote:
        deadline = time.monotonic() + timeout
        received = None
        while time.monotonic() < deadline:
            provider = self.provider
            if stop.is_set() or provider.shutdown.is_set():
                raise InterruptedError("Stock-price lookup canceled.")
            if provider.subscription_budget is not None and provider.subscription_budget.capacity("chain") == 0:
                self.close()
                raise ValueError("Recording reserves all quote lines; configure strikes manually or free capacity.")
            if provider.subscription_failure or not provider.isConnected():
                raise ConnectionError(provider.subscription_failure or "Stock-price connection lost.")
            self.start(stop)
            quote, error = self.snapshot()
            if error:
                raise ValueError(error)
            if self.sent and quote is not None and quote.reference is not None:
                received = received or time.monotonic()
                if time.monotonic() - received >= .25:
                    return quote
            stop.wait(.05)
        raise TimeoutError(f"{self.symbol}: stock price unavailable. Configure a manual strike selection.")

    def close(self):
        provider, req_id = self.provider, self.request_id
        if req_id is None:
            return
        quote, _ = self.snapshot()
        if quote is not None and quote.reference is not None:
            self.cached = quote
        try:
            if self.sent and provider.isConnected() and not provider.shutdown.is_set():
                provider._paced(provider.cancelMktData, req_id, stop=provider.shutdown)
        finally:
            if provider.subscription_budget is not None:
                provider.subscription_budget.release(provider, req_id, provider.release_pause)
            with provider.lock:
                provider.stock_quotes.pop(req_id, None)
                provider.completed.pop(req_id, None)
                provider.lookup_errors.pop(req_id, None)
            self.sent, self.request_id = False, None


def load_stock_reference(provider: IBProvider, symbol: str, currency: str,
                         stop: threading.Event, timeout: float = 12) -> StockQuote:
    stream = StockStream(provider, symbol, currency)
    try:
        return stream.reference(stop, timeout)
    finally:
        stream.close()


def load_option_chains(provider: IBProvider, symbol: str, currency: str,
                       stop: threading.Event, timeout: float = 30) -> list[OptionChain]:
    symbol, currency = symbol.strip().upper(), currency.strip().upper()
    if not symbol or not currency:
        raise ValueError("Enter a stock symbol and currency.")

    def request(send, storage):
        event = threading.Event()
        with provider.lock:
            req_id = provider._next_request
            provider._next_request += 1
            storage[req_id] = []
            provider.completed[req_id] = event
        try:
            if not provider._paced(send, req_id, stop=stop):
                raise InterruptedError("Option-chain lookup canceled.")
            deadline = time.monotonic() + timeout
            while not event.wait(.1):
                if stop.is_set() or provider.shutdown.is_set():
                    raise InterruptedError("Option-chain lookup canceled.")
                if provider.subscription_failure or not provider.isConnected():
                    raise ConnectionError(provider.subscription_failure or "Option-chain connection lost.")
                if time.monotonic() >= deadline:
                    raise TimeoutError("Option-chain lookup timed out; partial results were discarded.")
            if stop.is_set():
                raise InterruptedError("Option-chain lookup canceled.")
            with provider.lock:
                error = provider.lookup_errors.get(req_id)
                result = list(storage[req_id])
            if error:
                raise ValueError(error)
            return result
        finally:
            with provider.lock:
                storage.pop(req_id, None)
                provider.completed.pop(req_id, None)
                provider.lookup_errors.pop(req_id, None)

    stock = Contract()
    stock.symbol, stock.secType, stock.exchange, stock.currency = symbol, "STK", "SMART", currency
    contracts = request(lambda req_id: provider.reqContractDetails(req_id, stock), provider.details)
    matches = {contract.conId: contract for contract in contracts
               if contract.secType == "STK" and contract.symbol == symbol and contract.currency == currency}
    if len(matches) != 1:
        raise ValueError(f"{symbol}: expected one stock contract, found {len(matches)}; check symbol/currency.")
    con_id = next(iter(matches))
    chains = request(lambda req_id: provider.reqSecDefOptParams(req_id, symbol, "", "STK", con_id),
                     provider.option_chains)
    result = {}
    for exchange, underlying, trading_class, multiplier, expirations, strikes in chains:
        if exchange != "SMART" or underlying != con_id:
            continue
        dates = tuple(datetime.strptime(value, "%Y%m%d").date().isoformat() for value in expirations)
        values = tuple(value for value in strikes if 0 < value < 1e100)
        if dates and values:
            chain = OptionChain(symbol, currency, trading_class, multiplier, dates, values)
            result[chain.label] = chain
    if not result:
        raise ValueError(f"No SMART option chains returned for {symbol}.")
    return [result[label] for label in sorted(result)]


class MemoryQuotes:
    def write(self, quotes: list[Quote], moment: datetime, connected: bool) -> list[dict]:
        return [quote.row(moment, connected) for quote in quotes]


class ChainSession:
    def __init__(self, settings: Settings, budget: SubscriptionBudget,
                 emit: Callable[[str, object], None]):
        self.settings, self.budget, self.emit = settings, budget, emit
        self.provider = IBProvider(self._provider_event)
        self.provider.subscription_budget = budget
        self.provider.budget_role = "chain"
        self.paged_provider = WarmQuotes(self.provider)
        self.active_keys: tuple[OptionKey, ...] = ()
        self.saved_keys: tuple[OptionKey, ...] = ()
        self.stop_event = threading.Event()
        self.wake = threading.Event()
        self.commands: queue.SimpleQueue = queue.SimpleQueue()
        self.command_lock = threading.Lock()
        self.lookup_cancel = threading.Event()
        self.stock_stream: StockStream | None = None
        self.stock_streams: dict[tuple[str, str], StockStream] = {}
        self.stock_lock = threading.Lock()
        self.thread = threading.Thread(target=self._run, name="chain-quotes", daemon=True)

    def start(self):
        self.thread.start()

    def _provider_event(self, kind, payload):
        if kind == "fatal":
            self.stop()
        self.emit(kind, payload)

    def load(self, generation: int, symbol: str, currency: str):
        with self.command_lock:
            self.lookup_cancel.set()
            self.lookup_cancel = threading.Event()
            self._capture()
            self.paged_provider.update_selections([])
            self.commands.put(("load", (generation, symbol, currency, self.lookup_cancel)))
        self.wake.set()

    def watch(self, selections: list[Selection]):
        for selection in selections:
            selection.validate()
        self.commands.put(("watch", list(selections)))
        self.wake.set()

    def track(self, active_keys: tuple[OptionKey, ...], saved_keys: tuple[OptionKey, ...]):
        payload = tuple(dict.fromkeys(active_keys)), tuple(dict.fromkeys(saved_keys))
        self.commands.put(("track", payload))
        self.wake.set()

    def stop(self):
        self.stop_event.set()
        with self.command_lock:
            self.lookup_cancel.set()
        self.wake.set()

    def _capture(self):
        quotes, connected = self.snapshot()
        if quotes:
            self.emit("sample", MemoryQuotes().write(quotes, utc_now(), connected))

    def snapshot(self):
        return self.paged_provider.snapshot()

    def cached_selections(self):
        return selections_for_keys(self.paged_provider.cached_keys)

    def stock_snapshot(self):
        stream = self.stock_stream
        if stream is None:
            return None
        return self._stock_snapshot(stream)

    def _stock_snapshot(self, stream):
        quote, error = stream.snapshot()
        connected = (stream.sent and not self.stop_event.is_set() and self.provider.isConnected()
                     and self.provider.feed_connected and not self.provider.subscription_failure)
        return stream.symbol, stream.currency, quote, connected, error or self.provider.subscription_failure

    def stock_snapshots(self):
        with self.stock_lock:
            streams = tuple(self.stock_streams.values())
        return tuple(self._stock_snapshot(stream) for stream in streams)

    def _option_capacity(self):
        capacity = self.budget.capacity("chain")
        available = max(0, capacity - int(self.stock_stream is not None))
        if available != self.paged_provider.total_capacity:
            self.paged_provider.retain(self.active_keys, available)
        wanted = set(self.paged_provider.cached_stocks)
        if self.stock_stream is not None:
            wanted.add((self.stock_stream.symbol, self.stock_stream.currency))
        with self.stock_lock:
            removed = [self.stock_streams.pop(stock) for stock in tuple(self.stock_streams) if stock not in wanted]
            for stock in sorted(wanted):
                if stock not in self.stock_streams:
                    self.stock_streams[stock] = StockStream(self.provider, *stock)
            streams = tuple(self.stock_streams.values())
        for stream in removed:
            stream.close()
        for stream in streams:
            if capacity:
                stream.start(self.stop_event)
            else:
                stream.close()
        return available

    def _run(self):
        try:
            self.provider.start(replace(self.settings, selections=[], batch_size=199), self.stop_event)
            capacity = self._option_capacity()
            cycle = BatchCycle(replace(self.settings, selections=[], batch_size=max(1, capacity)),
                               self.paged_provider, MemoryQuotes(), self.emit)
            desired = []
            next_shared = 0.0
            while not self.stop_event.is_set():
                self.wake.clear()
                changed = False
                while True:
                    try:
                        kind, payload = self.commands.get_nowait()
                    except queue.Empty:
                        break
                    self._capture()
                    if kind == "load":
                        desired = []
                        self.paged_provider.schedule(self.saved_keys)
                        cycle.update([])
                        generation, symbol, currency, cancel = payload
                        if cancel.is_set():
                            continue
                        try:
                            with self.stock_lock:
                                stream = self.stock_streams.get((symbol, currency))
                            if stream is not None and stream.snapshot()[1]:
                                stream.close()
                                with self.stock_lock:
                                    self.stock_streams.pop((symbol, currency), None)
                                stream = None
                            self.stock_stream = stream or StockStream(self.provider, symbol, currency)
                            with self.stock_lock:
                                self.stock_streams[symbol, currency] = self.stock_stream
                            self.paged_provider.select_stock(symbol, currency)
                            self._option_capacity()
                            chains = load_option_chains(self.provider, symbol, currency, cancel)
                            try:
                                reference = self.stock_stream.reference(cancel)
                                self.emit("reference", (generation, symbol, currency, reference, ""))
                            except (ValueError, TimeoutError) as exc:
                                self.emit("reference", (generation, symbol, currency, None, str(exc)))
                            if not cancel.is_set():
                                self.emit("chains", (generation, symbol, chains, ""))
                        except InterruptedError:
                            if not cancel.is_set():
                                raise
                        except (ValueError, TimeoutError) as exc:
                            self.emit("chains", (generation, symbol, [], str(exc)))
                    elif kind == "track":
                        self.active_keys, self.saved_keys = payload
                    else:
                        desired = payload
                        self.paged_provider.browse(desired)
                    changed = True
                new_capacity = self._option_capacity()
                if time.monotonic() >= next_shared:
                    changed = self.paged_provider.refresh_shared() or changed
                    next_shared = time.monotonic() + .25
                if (changed or new_capacity != capacity
                        or max(1, self.paged_provider.remaining) != cycle.settings.batch_size):
                    self._capture()
                    capacity = new_capacity
                    paged = list(dict.fromkeys(
                        [*self.saved_keys, *(key for selection in desired for key in selection.contracts())]
                    ))
                    self.paged_provider.schedule(paged)
                    self.paged_provider.retain(self.active_keys, capacity)
                    remaining = self.paged_provider.remaining
                    cycle.settings = replace(cycle.settings, batch_size=max(1, remaining))
                    cycle.update(selections_for_keys([key for key in paged if key not in self.active_keys])
                                 if remaining else [])
                    self.emit("capacity", remaining)
                    needed = self.paged_provider.required
                    self.emit("retention", (needed, capacity))
                    if needed > capacity:
                        self.emit("log", f"Order/draft quotes need {needed} option lines; "
                                  f"only {capacity} remain. Free recording capacity for complete live coverage.")
                cycle.step(time.monotonic())
                self.wake.wait(.05)
            self._capture()
        except InterruptedError as exc:
            if not self.stop_event.is_set():
                self.emit("fatal", str(exc))
        except Exception as exc:
            self.emit("fatal", f"{type(exc).__name__}: {exc}")
        finally:
            try:
                try:
                    with self.stock_lock:
                        streams = tuple(self.stock_streams.values())
                    for stream in streams:
                        stream.close()
                finally:
                    self.provider.close()
            except Exception as exc:
                self.emit("fatal", f"Quote disconnect failed: {exc}")
            finally:
                self.emit("closed", None)
