from __future__ import annotations

import csv
import json
import math
import os
import queue
import re
import threading
import time
from dataclasses import asdict, dataclass, field, replace
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Protocol


ROOT = Path(__file__).resolve().parent.parent
SETTINGS = ROOT / "settings.json"
MARKET_TYPES = {1: "Live", 2: "Frozen", 3: "Delayed", 4: "Delayed frozen"}


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def timestamp(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds")


@dataclass(frozen=True)
class Selection:
    symbol: str
    expiration: str
    strikes: tuple[float, ...]
    rights: tuple[str, ...] = ("C", "P")
    exchange: str = "SMART"
    currency: str = "USD"
    trading_class: str = ""
    multiplier: str = "100"

    def validate(self) -> None:
        if not re.fullmatch(r"[A-Z0-9][A-Z0-9. -]{0,19}", self.symbol):
            raise ValueError("Symbol must be 1-20 uppercase letters, digits, spaces, dots or hyphens.")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", self.expiration):
            raise ValueError("Expiration must be YYYY-MM-DD.")
        date.fromisoformat(self.expiration)
        if not self.strikes or any(
            not math.isfinite(s) or s <= 0 or s > 1e9 for s in self.strikes
        ):
            raise ValueError("Enter at least one positive, finite strike.")
        if len(set(self.strikes)) != len(self.strikes):
            raise ValueError("Duplicate strikes are not allowed.")
        if not self.rights or any(r not in ("C", "P") for r in self.rights):
            raise ValueError("Choose calls, puts, or both.")
        if len(set(self.rights)) != len(self.rights):
            raise ValueError("Duplicate option rights are not allowed.")
        for label, value in (("Exchange", self.exchange), ("Currency", self.currency)):
            if not re.fullmatch(r"[A-Z0-9.]{1,20}", value):
                raise ValueError(f"{label} must contain uppercase letters, digits or dots.")
        if self.trading_class and not re.fullmatch(r"[A-Z0-9. -]{1,20}", self.trading_class):
            raise ValueError("Invalid trading class.")
        if not self.multiplier.isdigit() or int(self.multiplier) <= 0:
            raise ValueError("Multiplier must be a positive integer.")

    def contracts(self) -> list[OptionKey]:
        return [
            OptionKey(self.symbol, self.expiration, strike, right, self.exchange,
                      self.currency, self.trading_class, self.multiplier)
            for strike in self.strikes for right in self.rights
        ]


@dataclass(frozen=True)
class OptionKey:
    symbol: str
    expiration: str
    strike: float
    right: str
    exchange: str
    currency: str
    trading_class: str
    multiplier: str

    @property
    def label(self) -> str:
        return f"{self.symbol} {self.expiration} {self.strike:g} {self.right}"

@dataclass(frozen=True)
class StrikeQuery:
    symbol: str
    expiration: str
    minimum: float
    maximum: float
    exchange: str = "SMART"
    currency: str = "USD"
    trading_class: str = ""
    multiplier: str = "100"

    @property
    def template(self) -> Selection:
        return Selection(self.symbol, self.expiration, (self.minimum,), ("C", "P"),
                         self.exchange, self.currency, self.trading_class, self.multiplier)

    def validate(self) -> None:
        self.template.validate()
        if not math.isfinite(self.maximum) or not self.minimum <= self.maximum <= 1e9:
            raise ValueError("Maximum strike must be finite and at least the minimum strike.")

    @property
    def identity(self) -> tuple[str, ...]:
        return selection_identity(self.template)


def selection_identity(selection: Selection) -> tuple[str, ...]:
    return (selection.symbol, selection.expiration, selection.exchange,
            selection.currency, selection.trading_class, selection.multiplier)


def selections_from_checks(query: StrikeQuery, checked: set[tuple[float, str]]) -> list[Selection]:
    query.validate()
    grouped: dict[tuple[str, ...], list[float]] = {}
    for strike in sorted({strike for strike, _ in checked}):
        rights = tuple(right for right in ("C", "P") if (strike, right) in checked)
        grouped.setdefault(rights, []).append(strike)
    if any(right not in ("C", "P") for _, right in checked):
        raise ValueError("Option type must be call or put.")
    selections = [
        replace(query.template, strikes=tuple(strikes), rights=rights)
        for rights, strikes in grouped.items()
    ]
    for selection in selections:
        selection.validate()
    return selections


@dataclass
class Settings:
    host: str = "127.0.0.1"
    port: int = 7497
    client_id: int = 19
    interval_seconds: float = 10
    market_data_type: int = 1
    output_directory: str = str(ROOT / "data")
    selections: list[Selection] = field(default_factory=list)
    batch_size: int = 180
    batch_collect_seconds: float = 10
    batch_pause_seconds: float = 2
    request_spacing_seconds: float = .05
    batch_setup_timeout_seconds: float = 60

    def validate(self) -> None:
        if not self.host.strip():
            raise ValueError("Enter the TWS / Gateway host.")
        if not 1 <= self.port <= 65535:
            raise ValueError("Port must be between 1 and 65535.")
        if not 0 <= self.client_id <= 2_147_483_647:
            raise ValueError("Client ID must be a nonnegative 32-bit integer.")
        if not math.isfinite(self.interval_seconds) or self.interval_seconds < 1:
            raise ValueError("Recording interval must be at least one second.")
        if self.market_data_type not in MARKET_TYPES:
            raise ValueError("Choose a supported market data type.")
        if not self.output_directory.strip():
            raise ValueError("Choose an output directory.")
        if type(self.batch_size) is not int or not 1 <= self.batch_size <= 199:
            raise ValueError("Batch size must be an integer from 1 to 199 option contracts.")
        for label, value, minimum in (
            ("Batch collection window", self.batch_collect_seconds, 1),
            ("Pause between batches", self.batch_pause_seconds, .1),
            ("IB request spacing", self.request_spacing_seconds, .025),
            ("Batch setup timeout", self.batch_setup_timeout_seconds, 1),
        ):
            if not math.isfinite(value) or value < minimum:
                raise ValueError(f"{label} must be finite and at least {minimum} seconds.")
        keys: set[OptionKey] = set()
        for selection in self.selections:
            selection.validate()
            for key in selection.contracts():
                if key in keys:
                    raise ValueError(f"Duplicate selection: {key.label}")
                keys.add(key)

    @property
    def contracts(self) -> list[OptionKey]:
        return [key for selection in self.selections for key in selection.contracts()]

    @property
    def output_path(self) -> Path:
        path = Path(self.output_directory).expanduser()
        return path if path.is_absolute() else ROOT / path


def subscription_pages(selections: list[Selection], size: int) -> list[list[Selection]]:
    if type(size) is not int or not 1 <= size <= 199:
        raise ValueError("Subscription page size must be between 1 and 199.")
    groups: dict[tuple[str, ...], list[OptionKey]] = {}
    for selection in selections:
        groups.setdefault(selection_identity(selection), []).extend(selection.contracts())
    grouped_pages = []
    for keys in groups.values():
        keys.sort(key=lambda key: (key.strike, key.right))
        pages = []
        for offset in range(0, len(keys), size):
            chunk = keys[offset:offset + size]
            first = chunk[0]
            pages.append([
                Selection(first.symbol, first.expiration,
                          tuple(key.strike for key in chunk if key.right == right), (right,),
                          first.exchange, first.currency, first.trading_class, first.multiplier)
                for right in ("C", "P") if any(key.right == right for key in chunk)
            ])
        grouped_pages.append(pages)
    return [
        pages[index]
        for index in range(max((len(pages) for pages in grouped_pages), default=0))
        for pages in grouped_pages if index < len(pages)
    ]


def save_settings(settings: Settings, path: Path = SETTINGS) -> None:
    settings.validate()
    temporary = path.with_suffix(".json.tmp")
    with temporary.open("w", encoding="utf-8") as handle:
        json.dump(asdict(settings), handle, indent=2, allow_nan=False)
        handle.flush()
        os.fsync(handle.fileno())
    temporary.replace(path)


def load_settings(path: Path = SETTINGS) -> Settings:
    if not path.exists():
        return Settings()
    raw = json.loads(path.read_text(encoding="utf-8"))
    raw["selections"] = [
        Selection(**{**item, "strikes": tuple(float(s) for s in item["strikes"]),
                     "rights": tuple(item["rights"])})
        for item in raw.get("selections", [])
    ]
    settings = Settings(**raw)
    settings.validate()
    return settings


@dataclass
class Quote:
    key: OptionKey
    con_id: int = 0
    local_symbol: str = ""
    data_type: str = "Unknown"
    bid: float | None = None
    ask: float | None = None
    last: float | None = None
    close: float | None = None
    bid_at: str = ""
    ask_at: str = ""
    last_at: str = ""
    close_at: str = ""
    implied_volatility: float | None = None
    delta: float | None = None
    gamma: float | None = None
    vega: float | None = None
    theta: float | None = None
    model_price: float | None = None
    underlying_price: float | None = None
    greeks_at: str = ""
    error: str = ""

    def row(self, sampled_at: datetime, connected: bool) -> dict:
        result = asdict(self)
        result.pop("key")
        result.update(asdict(self.key))
        bid_ask = self.bid is not None and self.ask is not None and self.ask >= self.bid
        result["mid"] = (self.bid + self.ask) / 2 if bid_ask else None
        if not connected:
            status = "DISCONNECTED"
        elif self.error:
            status = "ERROR"
        elif not any(v is not None for v in (self.bid, self.ask, self.last, self.close)):
            status = "WAITING_FOR_PRICES"
        elif any(v is None for v in (
            self.implied_volatility, self.delta, self.gamma, self.vega, self.theta
        )):
            status = "PARTIAL"
        else:
            status = "OK"
        result.update(sampled_at_utc=timestamp(sampled_at), status=status)
        return result


COLUMNS = [
    "sampled_at_utc", "symbol", "expiration", "strike", "right", "exchange",
    "currency", "trading_class", "multiplier", "con_id", "local_symbol",
    "data_type", "status", "bid", "ask", "last", "close", "mid",
    "bid_at", "ask_at", "last_at", "close_at", "implied_volatility", "delta",
    "gamma", "vega", "theta", "model_price", "underlying_price", "greeks_at", "error",
]


def safe_component(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9.-]", "_", value)


def csv_path(directory: Path, key: OptionKey, moment: datetime) -> Path:
    moment = moment.astimezone(timezone.utc)
    start = moment.replace(hour=moment.hour // 2 * 2, minute=0, second=0, microsecond=0)
    end = start + timedelta(hours=2)
    identity = "_".join(safe_component(s) for s in (
        key.symbol, key.expiration, key.right, key.exchange, key.currency,
        key.trading_class or "default", key.multiplier,
    ))
    return directory / (
        f"options_{identity}_{start:%Y%m%dT%H%M%SZ}_{end:%Y%m%dT%H%M%SZ}.csv"
    )


class CsvRecorder:
    def __init__(self, directory: Path):
        self.directory = directory
        directory.mkdir(parents=True, exist_ok=True)

    def write(self, quotes: list[Quote], moment: datetime, connected: bool) -> list[dict]:
        rows = []
        grouped: dict[Path, list[dict]] = {}
        for quote in quotes:
            row = quote.row(moment, connected)
            rows.append(row)
            path = csv_path(self.directory, quote.key, moment)
            grouped.setdefault(path, []).append(row)
        for path, group in grouped.items():
            has_header = path.exists() and path.stat().st_size > 0
            with path.open("a", encoding="utf-8", newline="") as handle:
                writer = csv.DictWriter(handle, fieldnames=COLUMNS)
                if not has_header:
                    writer.writeheader()
                writer.writerows(group)
                handle.flush()
                os.fsync(handle.fileno())
        return rows


class Provider(Protocol):
    def start(self, settings: Settings, stop: threading.Event) -> None: ...
    def update_selections(self, selections: list[Selection]) -> None: ...
    def snapshot(self) -> tuple[list[Quote], bool]: ...
    def reconciled(self) -> bool: ...
    def close(self) -> None: ...


class QuoteSink(Protocol):
    def write(self, quotes: list[Quote], moment: datetime, connected: bool) -> list[dict]: ...


class BatchCycle:
    def __init__(self, settings: Settings, provider: Provider, recorder: QuoteSink,
                 emit: Callable[[str, object], None]):
        self.settings, self.provider, self.recorder, self.emit = settings, provider, recorder, emit
        self.pages = subscription_pages(settings.selections, settings.batch_size)
        self.allowed = set(settings.contracts)
        self.active: set[OptionKey] = set()
        self.index = 0
        self.current: int | None = None
        self.phase = "draining"
        self.deadline = 0.0
        self.next_sample = 0.0
        self.pause_required = False
        self.provider.update_selections([])
        self._progress()

    def _progress(self) -> None:
        key = next(iter(self.active), None)
        self.emit("batch", {
            "phase": self.phase, "page": self.current + 1 if self.current is not None else 0,
            "total": len(self.pages), "contracts": len(self.active),
            "symbol": key.symbol if key else "", "expiration": key.expiration if key else "",
        })

    def _capture(self) -> None:
        quotes, connected = self.provider.snapshot()
        quotes = [quote for quote in quotes if quote.key in self.active and quote.key in self.allowed]
        rows = self.recorder.write(quotes, utc_now(), connected)
        self.emit("sample", rows)

    def update(self, selections: list[Selection]) -> None:
        settings = replace(self.settings, selections=list(selections))
        settings.validate()
        self.allowed = set(settings.contracts)
        if self.phase == "collecting":
            self._capture()
        self.settings = settings
        self.pages = subscription_pages(selections, settings.batch_size)
        self.index = 0
        self.current = None
        self.active.clear()
        self.provider.update_selections([])
        self.phase = "draining"
        self.emit("updated", settings)
        self._progress()

    def step(self, now: float) -> None:
        ready = self.provider.reconciled()
        if self.phase == "draining" and ready:
            self.phase = "pausing"
            self.deadline = now + (self.settings.batch_pause_seconds if self.pause_required else 0)
            self._progress()
        if self.phase == "pausing" and now >= self.deadline:
            if not self.pages:
                self.phase, self.current = "idle", None
                self.active.clear()
                self._progress()
                return
            page = self.pages[self.index]
            self.current = self.index
            self.active = {key for selection in page for key in selection.contracts()}
            self.provider.update_selections(page)
            self.pause_required = True
            self.phase = "subscribing"
            self.deadline = now + self.settings.batch_setup_timeout_seconds
            self._progress()
            ready = self.provider.reconciled()
        if self.phase == "subscribing":
            if ready or now >= self.deadline:
                if not ready:
                    self.emit("log", "Batch setup timeout: recording available values; "
                              "unresolved contracts will remain explicitly incomplete.")
                self.phase = "collecting"
                self.deadline = now + self.settings.batch_collect_seconds
                self.next_sample = min(now + self.settings.interval_seconds, self.deadline)
                self._progress()
        if self.phase == "collecting" and now >= self.next_sample:
            self._capture()
            self.next_sample = min(now + self.settings.interval_seconds, self.deadline)
            if now >= self.deadline:
                self.provider.update_selections([])
                self.phase = "draining"
                self.index = (self.index + 1) % len(self.pages)
                self._progress()

    def finish(self) -> None:
        if self.phase == "collecting":
            self._capture()


class RecordingSession:
    def __init__(self, settings: Settings, provider: Provider,
                 emit: Callable[[str, object], None]):
        self.settings = settings
        self.provider = provider
        self.quote_source = provider
        self.emit = emit
        self.stop_event = threading.Event()
        self.wake = threading.Event()
        self.updates: queue.SimpleQueue[list[Selection]] = queue.SimpleQueue()
        self.thread = threading.Thread(target=self._run, name="recorder", daemon=True)

    def start(self) -> None:
        self.settings.validate()
        if not self.settings.contracts:
            raise ValueError("Add at least one option selection.")
        self.thread.start()

    def stop(self) -> None:
        self.stop_event.set()
        self.wake.set()

    def update_selections(self, selections: list[Selection]) -> None:
        replace(self.settings, selections=selections).validate()
        if self.stop_event.is_set():
            raise ValueError("Recording is stopping; wait before applying changes.")
        self.updates.put(list(selections))
        self.wake.set()

    def _run(self) -> None:
        try:
            recorder = CsvRecorder(self.settings.output_path)
            self.provider.start(replace(self.settings, selections=[]), self.stop_event)
            from .quote_pool import SharedQuotes

            shared_quotes = getattr(self.provider, "shared_quotes", None)
            if shared_quotes is not None:
                self.quote_source = shared_quotes()
            cycle = BatchCycle(self.settings, self.quote_source, recorder, self.emit)
            next_shared = 0.0
            while not self.stop_event.is_set():
                self.wake.clear()
                selections = None
                while True:
                    try:
                        selections = self.updates.get_nowait()
                    except queue.Empty:
                        break
                if selections is not None:
                    cycle.update(selections)
                    self.settings = cycle.settings
                if isinstance(self.quote_source, SharedQuotes) and time.monotonic() >= next_shared:
                    self.quote_source.refresh_shared()
                    next_shared = time.monotonic() + .25
                cycle.step(time.monotonic())
                self.wake.wait(.05)
            cycle.finish()
        except Exception as exc:
            self.emit("fatal", f"{type(exc).__name__}: {exc}")
        finally:
            try:
                self.provider.close()
            except Exception as exc:
                self.emit("fatal", f"Disconnect failed: {exc}")
            self.emit("stopped", None)
