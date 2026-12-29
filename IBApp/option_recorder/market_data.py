from __future__ import annotations

import math
import threading
import time
from dataclasses import dataclass, replace
from datetime import datetime, time as wall_time, timezone
from typing import TYPE_CHECKING
from zoneinfo import ZoneInfo

from .core import OptionKey, Quote, timestamp, utc_now

if TYPE_CHECKING:
    from .broker import IBProvider


RECORDING_MODES = {1: "Auto Live/Frozen (US Eastern)", 3: "Delayed", 4: "Delayed frozen"}
HISTORICAL_PREFIX = "Historical BID_ASK @ "
EASTERN = ZoneInfo("America/New_York")


def recording_market_type(configured: int, moment: datetime) -> int:
    if configured in (3, 4):
        return configured
    local = moment.astimezone(EASTERN)
    return 1 if local.weekday() < 5 and wall_time(9, 30) <= local.time() < wall_time(16) else 2


def valid_bid_ask(bid: float | None, ask: float | None) -> bool:
    return (bid is not None and ask is not None and math.isfinite(bid)
            and math.isfinite(ask) and 0 <= bid <= ask < 1e100)


def historical_quote_time(data_type: str) -> datetime | None:
    if not data_type.startswith(HISTORICAL_PREFIX):
        return None
    return datetime.fromisoformat(data_type[len(HISTORICAL_PREFIX):].partition(" | ")[0])


@dataclass(frozen=True)
class HistoricalQuote:
    bid: float
    ask: float
    quoted_at: datetime
    received_at: datetime

    def apply(self, quote: Quote) -> Quote:
        return replace(
            quote, bid=self.bid, ask=self.ask,
            bid_at=timestamp(self.received_at), ask_at=timestamp(self.received_at),
            data_type=f"{HISTORICAL_PREFIX}{timestamp(self.quoted_at)} | stream: {quote.data_type}",
        )


@dataclass
class HistoricalRequest:
    request_id: int
    subscription_id: int
    key: OptionKey
    started: float
    end: datetime
    latest: tuple | None = None


class HistoricalFallback:
    # BID_ASK counts twice: this permits fewer than 60 historical units per 10 minutes.
    REQUEST_GAP = 21.0
    RETRY_GAP = 60.0
    GRACE = 2.0
    TIMEOUT = 15.0

    def __init__(self, provider: IBProvider):
        self.provider = provider
        self.started: dict[int, float] = {}
        self.results: dict[int, HistoricalQuote] = {}
        self.errors: dict[int, str] = {}
        self.last_attempt: dict[OptionKey, float] = {}
        self.next_request_at = 0.0
        self.pending: HistoricalRequest | None = None

    def prune(self) -> None:
        active = self.provider.quotes
        for values in (self.started, self.results, self.errors):
            for req_id in list(values):
                if req_id not in active:
                    del values[req_id]
        if self.pending is not None and self.pending.subscription_id not in active:
            self.pending = None

    def fail(self, request_id: int, message: str) -> None:
        pending = self.pending
        if pending is not None and pending.request_id == request_id:
            if pending.subscription_id in self.provider.quotes:
                self.errors[pending.subscription_id] = message
            self.pending = None

    def poll(self, stop: threading.Event, now: float | None = None) -> None:
        provider = self.provider
        now = time.monotonic() if now is None else now
        if stop.is_set() or provider.shutdown.is_set() or not provider.feed_connected:
            return
        expired = ""
        with provider.lock:
            pending = self.pending
            if pending is not None and now - pending.started >= self.TIMEOUT:
                expired = f"{pending.key.label}: historical BID_ASK timed out; retaining missing/stale status."
                self.fail(pending.request_id, expired)
            candidates = [
                (req_id, quote) for req_id, quote in provider.quotes.items()
                if req_id in provider.subscribed and req_id in self.started
                and now - self.started[req_id] >= self.GRACE
                and now - self.last_attempt.get(quote.key, -math.inf) >= self.RETRY_GAP
                and not valid_bid_ask(quote.bid, quote.ask)
                and quote.key in provider.contract_cache
            ]
            request = None
            budget = provider.subscription_budget
            if (self.pending is None and now >= self.next_request_at and candidates
                    and (budget is None or budget.reserve_history(now))):
                req_id, quote = min(candidates, key=lambda item: self.last_attempt.get(item[1].key, -math.inf))
                request = HistoricalRequest(provider._next_request, req_id, quote.key, now,
                                            utc_now().replace(microsecond=0))
                provider._next_request += 1
                self.pending = request
                self.errors.pop(req_id, None)
                self.last_attempt[quote.key] = now
                self.next_request_at = now + self.REQUEST_GAP
                contract = provider.contract_cache[quote.key]
        if expired:
            provider.emit("log", expired)
        if request is not None:
            provider.emit("log", f"{request.key.label}: missing bid/ask; requesting last historical BID_ASK.")
            before_send = time.monotonic()
            sent = False
            try:
                sent = provider._paced(
                    provider.reqHistoricalTicks, request.request_id, contract, "",
                    request.end.strftime("%Y%m%d %H:%M:%S UTC"), 1, "BID_ASK", 0, True, [], stop=stop,
                )
            finally:
                with provider.lock:
                    elapsed = time.monotonic() - before_send
                    self.next_request_at = max(self.next_request_at, now + elapsed + self.REQUEST_GAP)
                    if provider.subscription_budget is not None:
                        provider.subscription_budget.history_sent(self.next_request_at)
                    self.last_attempt[request.key] = now + elapsed
                    if self.pending is request:
                        if sent:
                            request.started += elapsed
                        else:
                            self.pending = None

    def receive(self, request_id: int, ticks, done: bool) -> None:
        provider = self.provider
        message = ""
        with provider.lock:
            request = self.pending
            if request is None or request.request_id != request_id:
                return
            if request.subscription_id not in provider.quotes or provider.shutdown.is_set():
                self.pending = None
                return
            for tick in ticks:
                value = (tick.time, tick.priceBid, tick.priceAsk, tick.sizeBid, tick.sizeAsk)
                if request.latest is None or value[0] >= request.latest[0]:
                    request.latest = value
            if not done:
                return
            latest = request.latest
            if (latest is None or not 0 < latest[0] <= request.end.timestamp()
                    or not valid_bid_ask(latest[1], latest[2]) or latest[3] <= 0 or latest[4] <= 0):
                message = f"{request.key.label}: no valid last historical BID_ASK (missing or withdrawn quote)."
                self.fail(request_id, message)
            else:
                quoted = datetime.fromtimestamp(latest[0], timezone.utc)
                self.results[request.subscription_id] = HistoricalQuote(latest[1], latest[2], quoted, utc_now())
                self.errors.pop(request.subscription_id, None)
                self.pending = None
                message = f"{request.key.label}: historical BID_ASK quote time {timestamp(quoted)}."
        provider.emit("log", message)

    def quote(self, req_id: int, quote: Quote) -> Quote:
        result = replace(quote)
        if not valid_bid_ask(quote.bid, quote.ask):
            historical = self.results.get(req_id)
            if historical is not None:
                result = historical.apply(result)
            error = self.errors.get(req_id)
            if error:
                result.error = "; ".join(part for part in (result.error, error) if part)
        return result
