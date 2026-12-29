from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import datetime
from decimal import Decimal
from typing import Mapping, Sequence

from .core import OptionKey, Selection, utc_now
from .market_data import historical_quote_time
from .trading import TradeLeg


STRATEGIES = ("Vertical", "Calendar", "Diagonal", "Butterfly")


def strike_text(value: float) -> str:
    return format(Decimal(str(value)).normalize(), "f")


def spread_legs(kind: str, keys: Sequence[OptionKey], reverse: bool = False) -> tuple[TradeLeg, ...]:
    if kind not in STRATEGIES or len(keys) != (3 if kind == "Butterfly" else 2):
        raise ValueError("Select two contracts, or three contracts for a butterfly.")
    if len({(key.symbol, key.right, key.currency, key.multiplier,
             key.trading_class, key.exchange) for key in keys}) != 1:
        raise ValueError("Select the same stock, option type, currency, multiplier and contract class.")
    expirations = {key.expiration for key in keys}
    strikes = [Decimal(str(key.strike)) for key in keys]
    if kind == "Vertical" and (len(expirations) != 1 or len(set(strikes)) != 2):
        raise ValueError("A vertical needs the same expiration and different strikes.")
    if kind == "Calendar" and (len(expirations) != 2 or len(set(strikes)) != 1):
        raise ValueError("A calendar needs different expirations and the same strike.")
    if kind == "Diagonal" and (len(expirations) != 2 or len(set(strikes)) != 2):
        raise ValueError("A diagonal needs different expirations and different strikes.")
    if kind == "Butterfly":
        if (len(expirations) != 1 or not strikes[0] < strikes[1] < strikes[2]
                or strikes[1] - strikes[0] != strikes[2] - strikes[1]):
            raise ValueError("A standard butterfly needs one expiration and equally spaced lower/body/upper strikes.")
    actions = ("BUY", "SELL", "BUY") if kind == "Butterfly" else ("BUY", "SELL")
    ratios = (1, 2, 1) if kind == "Butterfly" else (1, 1)
    return tuple(
        TradeLeg(key, ("SELL" if action == "BUY" else "BUY") if reverse else action, ratio)
        for key, action, ratio in zip(keys, actions, ratios)
    )


@dataclass(frozen=True)
class MonitoredPrice:
    key: OptionKey
    bid: float | None
    ask: float | None
    bid_at: str
    ask_at: str
    data_type: str
    status: str
    error: str = ""
    cached: bool = False
    latest_status: str = ""
    latest_error: str = ""

    @classmethod
    def from_row(cls, row: dict) -> MonitoredPrice:
        key = OptionKey(*(row[name] for name in (
            "symbol", "expiration", "strike", "right", "exchange",
            "currency", "trading_class", "multiplier",
        )))
        return cls(key, row["bid"], row["ask"], row["bid_at"], row["ask_at"],
                   row["data_type"], row["status"], row["error"])

    @property
    def bid_ask(self) -> tuple[Decimal, Decimal] | None:
        if self.status not in ("OK", "PARTIAL") or self.bid is None or self.ask is None:
            return None
        bid, ask = Decimal(str(self.bid)), Decimal(str(self.ask))
        if not bid.is_finite() or not ask.is_finite() or not 0 <= bid <= ask:
            return None
        return bid, ask

    @property
    def received_at(self) -> datetime | None:
        if not self.bid_at or not self.ask_at:
            return None
        return min(datetime.fromisoformat(self.bid_at), datetime.fromisoformat(self.ask_at))

    def age(self, now: datetime | None = None) -> str:
        received = self.priced_at
        return f"{max(0, ((now or utc_now()) - received).total_seconds()):.0f}s" \
            if received is not None else "unknown"

    @property
    def priced_at(self) -> datetime | None:
        return historical_quote_time(self.data_type) or self.received_at

    @property
    def state(self) -> str:
        if self.cached:
            return f"Cached; latest: {self.latest_error or self.latest_status}"
        return self.error or self.status


@dataclass(frozen=True)
class MonitoredSnapshot:
    selections: tuple[Selection, ...] = ()
    prices: Mapping[OptionKey, MonitoredPrice] = field(default_factory=dict)
    recording: bool = False

    def price_for(self, key: OptionKey) -> MonitoredPrice | None:
        exact = self.prices.get(key)
        if exact is not None:
            return exact
        matches = [price for source, price in self.prices.items()
                   if replace(source, exchange=key.exchange) == key]
        return matches[0] if len(matches) == 1 else None


class PriceBook:
    def __init__(self):
        self.prices: dict[OptionKey, MonitoredPrice] = {}

    def retain(self, selections: Sequence[Selection]) -> None:
        allowed = {key for selection in selections for key in selection.contracts()}
        self.prices = {key: price for key, price in self.prices.items() if key in allowed}

    def update(self, rows: list[dict], selections: Sequence[Selection]) -> None:
        self.retain(selections)
        allowed = {key for selection in selections for key in selection.contracts()}
        for row in rows:
            price = MonitoredPrice.from_row(row)
            if price.key in allowed:
                previous = self.prices.get(price.key)
                if price.bid_ask is None and previous is not None and previous.bid_ask is not None:
                    price = replace(previous, cached=True, latest_status=price.status, latest_error=price.error)
                elif (previous is not None and previous.bid_ask is not None
                      and previous.priced_at is not None and price.priced_at is not None
                      and price.priced_at < previous.priced_at):
                    price = previous
                self.prices[price.key] = price

    def snapshot(self, selections: Sequence[Selection], recording: bool) -> MonitoredSnapshot:
        return MonitoredSnapshot(tuple(selections), dict(self.prices), recording)


@dataclass(frozen=True)
class SpreadEstimate:
    bid: Decimal
    ask: Decimal

    @property
    def mid(self) -> Decimal:
        return (self.bid + self.ask) / 2

    @property
    def net(self) -> str:
        return "DEBIT" if self.mid > 0 else "CREDIT" if self.mid < 0 else "EVEN"


def estimate_spread(legs: Sequence[TradeLeg], snapshot: MonitoredSnapshot) -> SpreadEstimate | None:
    if not legs:
        return None
    bid = ask = Decimal(0)
    for leg in legs:
        price = snapshot.price_for(leg.key)
        pair = price.bid_ask if price is not None else None
        if pair is None:
            return None
        if leg.action not in ("BUY", "SELL") or type(leg.ratio) is not int or leg.ratio <= 0:
            raise ValueError("A priced leg needs BUY/SELL and a positive integer ratio.")
        if leg.action == "BUY":
            bid += pair[0] * leg.ratio
            ask += pair[1] * leg.ratio
        else:
            bid -= pair[1] * leg.ratio
            ask -= pair[0] * leg.ratio
    return SpreadEstimate(bid, ask)


def estimate_text(legs: Sequence[TradeLeg], snapshot: MonitoredSnapshot) -> str:
    estimate = estimate_spread(legs, snapshot)
    if not legs:
        return "Open Spread templates or add custom legs to estimate from monitored bid/ask."
    if estimate is None:
        return "Mid unavailable: one or more legs lack valid monitored bid/ask. No last/close substitution."
    prices = [snapshot.price_for(leg.key) for leg in legs]
    receipts = [price.priced_at for price in prices if price is not None]
    known_receipts = [value for value in receipts if value is not None]
    oldest = min(known_receipts) if known_receipts and len(known_receipts) == len(prices) else None
    age = f"{max(0, (utc_now() - oldest).total_seconds()):.0f}s" if oldest is not None else "unknown"
    modes = ", ".join(sorted({price.data_type for price in prices if price is not None}))
    retained = sorted({price.latest_status for price in prices if price is not None and price.cached})
    cached = f" Retained prior valid quotes; latest statuses: {', '.join(retained)}." if retained else ""
    return (
        f"Indicative mid/share: {abs(estimate.mid):.4f} {estimate.net} | "
        f"synthetic bid/ask: {estimate.bid:.4f} / {estimate.ask:.4f}\n"
        f"Cached monitored quotes ({'running' if snapshot.recording else 'stopped/disconnected'}); "
        f"oldest bid/ask quote/receipt age: {age}; data: {modes}.{cached} Not a synchronous combo quote."
    )
