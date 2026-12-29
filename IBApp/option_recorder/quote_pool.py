from __future__ import annotations

import threading
from dataclasses import replace

from .broker import IBProvider
from .core import OptionKey, Selection


def selections_for_keys(keys: list[OptionKey] | tuple[OptionKey, ...]) -> list[Selection]:
    groups = {}
    for key in dict.fromkeys(keys):
        identity = (key.symbol, key.expiration, key.right, key.exchange, key.currency,
                    key.trading_class, key.multiplier)
        groups.setdefault(identity, []).append(key.strike)
    return [Selection(symbol, expiration, tuple(sorted(strikes)), (right,), exchange, currency, name, multiplier)
            for (symbol, expiration, right, exchange, currency, name, multiplier), strikes in groups.items()]


class SharedQuotes:
    """Keep requested legs while reusing matching physical streams on the same TWS."""

    def __init__(self, provider: IBProvider):
        self.provider = provider
        self.lock = threading.Lock()
        self.keys: tuple[OptionKey, ...] = ()
        self.capacity = provider.batch_limit
        self.page: list[Selection] = []
        self.borrowed = {}
        self.local_sources = {}

    @property
    def remaining(self):
        with self.lock:
            return max(0, self.capacity - len(self._physical_keys(self.keys)))

    @property
    def required(self):
        with self.lock:
            return len(self._physical_keys(self.keys))

    def _physical_keys(self, keys):
        return list(dict.fromkeys(self.local_sources[key] if key in self.local_sources else key
                                  for key in keys if key not in self.borrowed or key in self.local_sources))

    def retain(self, keys: tuple[OptionKey, ...], capacity: int):
        with self.lock:
            self.keys, self.capacity = keys, capacity
            self._apply()

    def update_selections(self, selections: list[Selection]):
        with self.lock:
            self.page = selections
            self._apply()

    def _find_existing(self, wanted):
        provider, budget = self.provider, self.provider.subscription_budget
        self.local_sources = {}
        if budget is None or not wanted:
            return {}
        with provider.lock:
            owned = {quote.key for req_id, quote in provider.quotes.items() if req_id in provider.subscribed}
            resolved = {key: provider.contract_cache[key].conId for key in wanted if key in provider.contract_cache}
        with budget.lock:
            sources = {}
            for source, req_id in budget.leases:
                if isinstance(source, IBProvider):
                    sources.setdefault(source, set()).add(req_id)
        candidates = {}
        for source, leased in sources.items():
            if (source.host, source.port) != (provider.host, provider.port) or source.shutdown.is_set():
                continue
            quotes, connected = source.snapshot()
            if not connected or source.subscription_failure:
                continue
            with source.lock:
                active = {quote.key for req_id, quote in source.quotes.items()
                          if req_id in source.subscribed and req_id in leased}
                contracts = {key: source.contract_cache[key].conId for key in active if key in source.contract_cache}
            for quote in quotes:
                if quote.key in active:
                    candidates[quote.key] = quote, contracts.get(quote.key), source
        borrowed = {}
        for key in wanted:
            if key in owned:
                continue
            if key in candidates:
                borrowed[key] = candidates[key][0]
                if candidates[key][2] is provider:
                    self.local_sources[key] = candidates[key][0].key
            elif key in resolved:
                match = next(((quote, source) for quote, con_id, source in candidates.values()
                              if con_id == resolved[key]
                              and replace(quote.key, trading_class=key.trading_class) == key), None)
                if match is not None:
                    borrowed[key] = replace(match[0], key=key)
                    if match[1] is provider:
                        self.local_sources[key] = match[0].key
        return borrowed

    def _apply(self):
        page = list(dict.fromkeys(key for selection in self.page for key in selection.contracts()))
        cached = self._cached_keys(page)
        wanted = list(dict.fromkeys([*self.keys, *page, *cached]))
        self.borrowed = self._find_existing(wanted)
        physical = self._choose_streams(page, cached)
        self.borrowed = {key: quote for key, quote in self.borrowed.items()
                         if key not in self.local_sources or self.local_sources[key] in physical}
        self.provider.update_selections(selections_for_keys(physical))

    def _cached_keys(self, page):
        return ()

    def _choose_streams(self, page, cached):
        retained = self._physical_keys(self.keys)[:self.capacity]
        available = self.capacity - len(retained)
        page = [key for key in self._physical_keys(page) if key not in retained][:available]
        return retained + page

    def refresh_shared(self):
        with self.lock:
            previous = set(self.borrowed)
            self._apply()
            return previous != set(self.borrowed)

    def snapshot(self):
        with self.lock:
            borrowed = dict(self.borrowed)
        quotes, connected = self.provider.snapshot()
        values = {quote.key: quote for quote in quotes}
        values.update(borrowed)
        return list(values.values()), connected

    def reconciled(self):
        return self.provider.reconciled()


class WarmQuotes(SharedQuotes):
    """Use spare chain capacity for FIFO-cached browse streams and their stock feeds."""

    def __init__(self, provider: IBProvider):
        super().__init__(provider)
        self.total_capacity = self.capacity
        self.selected_stock: tuple[str, str] | None = None
        self.browse_keys: set[OptionKey] = set()
        self.current_browse: set[OptionKey] = set()
        self.regular_keys: tuple[OptionKey, ...] = ()
        self.cache: dict[OptionKey, bool] = {}
        self.stock_keys: set[tuple[str, str]] = set()

    def browse(self, selections):
        keys = {key for selection in selections for key in selection.contracts()}
        with self.lock:
            if not keys:
                self.browse_keys.difference_update(self.current_browse)
                self.cache = {key: value for key, value in self.cache.items() if key not in self.current_browse}
            self.current_browse = keys
            self.browse_keys.update(keys)
            self._apply()

    def select_stock(self, symbol, currency):
        with self.lock:
            self.selected_stock = symbol, currency
            self._apply()

    def schedule(self, keys):
        with self.lock:
            self.regular_keys = tuple(keys)
            self._apply()

    def retain(self, keys, capacity):
        with self.lock:
            self.keys, self.total_capacity = keys, capacity
            self._apply()

    @property
    def cached_stocks(self):
        with self.lock:
            return frozenset(self.stock_keys)

    @property
    def cached_keys(self):
        with self.lock:
            return tuple(self.cache)

    def _cached_keys(self, page):
        with self.provider.lock:
            states = {quote.key: (req_id in self.provider.subscribed, quote.error)
                      for req_id, quote in self.provider.quotes.items()}
        current = set(page)
        for key in tuple(self.cache):
            active, error = states.get(self.local_sources.get(key, key), (False, ""))
            borrowed = self.borrowed.get(key)
            live = active or borrowed is not None and not borrowed.error
            self.cache[key] = self.cache[key] or live
            if key not in current and (error or not self.cache[key]):
                self.cache.pop(key)
        for key in page:
            if key in self.browse_keys:
                self.cache.setdefault(key, False)
        return tuple(reversed(self.cache))

    def _choose_streams(self, page, cached):
        self.capacity = self.total_capacity
        physical = super()._choose_streams(page, ())
        available = self.total_capacity - len(physical)
        used = set(physical)
        required = set(self._physical_keys(self.keys))
        foreground = min(len(set(self._physical_keys(self.regular_keys)) - required),
                         max(0, self.total_capacity - len(required)))
        stock_allowance = max(0, self.total_capacity - len(required) - foreground)
        stocks = set()
        kept = set()
        exhausted = False
        for key in cached:
            stock = key.symbol, key.currency
            needs_stock = self.selected_stock is not None and stock != self.selected_stock and stock not in stocks
            source = self._physical_keys((key,))
            added = [value for value in source if value not in used]
            cost = len(added) + int(needs_stock)
            if (cost > available or (needs_stock and len(stocks) >= stock_allowance)
                    or (exhausted and cost)):
                exhausted = True
                continue
            available -= cost
            physical.extend(added)
            used.update(added)
            kept.add(key)
            if needs_stock:
                stocks.add(stock)
        self.capacity -= len(stocks)
        self.stock_keys = stocks
        self.cache = {key: value for key, value in self.cache.items() if key in kept}
        self.borrowed = {key: quote for key, quote in self.borrowed.items()
                         if key in self.keys or key in page or key in kept}
        return physical
