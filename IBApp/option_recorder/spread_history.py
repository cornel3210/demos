from __future__ import annotations

import json
import os
import tempfile
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path

from .core import ROOT, OptionKey, timestamp, utc_now
from .trading import DIRECT_ROUTES, ComboTicket, TradeLeg, validate_combo_legs


@dataclass(frozen=True)
class SavedSpread:
    legs: tuple[TradeLeg, ...]
    quantity: int
    route: str
    tif: str
    last_used_at: str

    def validate(self):
        validate_combo_legs(self.legs, self.route)
        if self.route not in DIRECT_ROUTES or self.tif not in ("DAY", "GTC"):
            raise ValueError("Unsupported saved spread route or time in force.")
        if type(self.quantity) is not int or not 1 <= self.quantity <= 2_147_483_647:
            raise ValueError("Saved spread quantity must be a positive integer.")
        if datetime.fromisoformat(self.last_used_at).tzinfo is None:
            raise ValueError("Saved spread time must include a time zone.")

    @property
    def identity(self):
        return tuple(sorted((leg.key.symbol, leg.key.expiration, leg.key.strike, leg.key.right,
                             leg.key.currency, leg.key.trading_class, leg.key.multiplier, leg.action, leg.ratio)
                            for leg in self.legs))

    @property
    def label(self):
        return " / ".join(f"{leg.action} {leg.ratio} {leg.key.label}" for leg in self.legs)


class SpreadHistory:
    def __init__(self, path: Path = ROOT / "spread_history.json"):
        self.path = path

    def load(self) -> tuple[SavedSpread, ...]:
        try:
            text = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return ()
        try:
            data = json.loads(text)
            if not isinstance(data, dict) or data.get("version") != 1 or not isinstance(data.get("spreads"), list):
                raise ValueError("Unsupported spread history format.")
            records = []
            for record in data["spreads"]:
                legs = tuple(TradeLeg(OptionKey(**leg["key"]), leg["action"], leg["ratio"])
                             for leg in record["legs"])
                saved = SavedSpread(legs, record["quantity"], record["route"], record["tif"], record["last_used_at"])
                saved.validate()
                records.append(saved)
            return tuple(records)
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"Invalid spread history in {self.path}: {exc}") from exc

    def record(self, ticket: ComboTicket) -> tuple[SavedSpread, ...]:
        ticket.validate()
        saved = SavedSpread(ticket.legs, ticket.quantity, ticket.route, ticket.tif, timestamp(utc_now()))
        saved.validate()
        records = (saved, *(record for record in self.load() if record.identity != saved.identity))
        self._write(records)
        return records

    def delete(self, selected: tuple[SavedSpread, ...]) -> tuple[SavedSpread, ...]:
        identities = {record.identity for record in selected}
        current = self.load()
        retained = tuple(record for record in current if record.identity not in identities)
        if len(retained) != len(current):
            self._write(retained)
        return retained

    def _write(self, records: tuple[SavedSpread, ...]) -> None:
        data = {"version": 1, "spreads": [asdict(record) for record in records]}
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.path.parent,
                                             prefix=self.path.name + ".", suffix=".tmp", delete=False) as file:
                temporary = Path(file.name)
                json.dump(data, file, indent=2, allow_nan=False)
                file.write("\n")
                file.flush()
                os.fsync(file.fileno())
            os.replace(temporary, self.path)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
