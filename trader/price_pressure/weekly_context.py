import numpy as np
import pandas as pd

from .candle_states import CANDLE_NAMES, causal_atr, symbolic_bars


def weekly_names(frequency):
    fields = [
        "previous_return_atr",
        "previous_range_atr",
        "previous_efficiency",
        "previous_close_zone_bucket",
        *(f"closing_day_{name}" for name in CANDLE_NAMES),
    ]
    if frequency == "hourly":
        fields += [
            *(f"preceding_closing_bar_{name}" for name in CANDLE_NAMES),
            *(f"closing_bar_{name}" for name in CANDLE_NAMES),
        ]
    fields += [
        "current_return_atr",
        "current_range_atr",
        "current_efficiency",
        "current_elapsed_fraction",
        "source_closing_bar_known",
    ]
    return [f"calendar_week_{name}" for name in fields]


class WeeklyContext:
    def __init__(self, frame, frequency, calendar, timing, minutes, ends):
        self.frame, self.frequency = frame, frequency
        self.calendar, self.timing, self.minutes, self.ends = calendar, timing, minutes, ends
        local = calendar.tz_convert("America/New_York") if frequency == "hourly" else calendar
        iso = local.isocalendar()
        self.weeks = (iso["year"] * 100 + iso["week"]).to_numpy(dtype=int)
        self.week_positions = {
            int(week): np.flatnonzero(self.weeks == week) for week in np.unique(self.weeks)
        }
        self.week_ids = np.asarray(list(self.week_positions), dtype=int)
        self.week_end_locations = np.asarray(
            [positions[-1] for positions in self.week_positions.values()], dtype=int
        )
        self.lookup = {stamp.value: i for i, stamp in enumerate(calendar)}
        self.raw_lookup, self.positions = {}, {}
        for i, stamp in enumerate(frame["timestamp"]):
            key = pd.Timestamp(stamp).normalize().value if frequency == "daily" else stamp.value
            location = self.lookup.get(key)
            if location is not None:
                self.raw_lookup[location] = i
                self.positions.setdefault(int(timing[location, 5]), []).append(i)
        self.daily = pd.DataFrame(
            index=np.arange(timing[:, 5].min(), timing[:, 5].max() + 1),
            columns=["open", "high", "low", "close"],
            dtype=float,
        )
        for session, positions in self.positions.items():
            locations = np.flatnonzero(timing[:, 5] == session)
            expected = calendar[locations].as_unit("ns")
            observed = pd.DatetimeIndex(frame.iloc[positions]["timestamp"])
            if frequency == "daily":
                observed = observed.normalize()
            if not observed.as_unit("ns").equals(expected):
                continue
            rows = frame.iloc[positions]
            self.daily.loc[session] = [
                rows["open"].iloc[0],
                rows["high"].max(),
                rows["low"].min(),
                rows["close"].iloc[-1],
            ]
        complete_daily = self.daily.dropna()
        self.daily_atr = (
            causal_atr(complete_daily).reindex(self.daily.index).ffill().shift(1).to_numpy()
        )
        complete_symbols, complete_known = symbolic_bars(complete_daily)
        self.daily_symbols = np.zeros((len(self.daily), len(CANDLE_NAMES)), dtype=np.float32)
        self.daily_known = np.zeros(len(self.daily), dtype=bool)
        self.daily_symbols[complete_daily.index.to_numpy(dtype=int)] = complete_symbols
        self.daily_known[complete_daily.index.to_numpy(dtype=int)] = complete_known
        self.hour_symbols, self.hour_known = symbolic_bars(frame)
        self.profiles = {}
        for week, locations in self.week_positions.items():
            if any(int(location) not in self.raw_lookup for location in locations):
                continue
            sessions = np.unique(timing[locations, 5])
            daily = self.daily.loc[sessions]
            normalizer = self.daily_atr[sessions[0]]
            if not np.isfinite(normalizer) or normalizer <= 0 or daily.isna().any().any():
                continue
            closing_session = int(sessions[-1])
            closing_raw = self.raw_lookup[int(locations[-1])]
            if not self.daily_known[closing_session] or not self.hour_known[closing_raw]:
                continue
            opened, closed = float(daily["open"].iloc[0]), float(daily["close"].iloc[-1])
            high, low = float(daily["high"].max()), float(daily["low"].min())
            motion = np.abs(np.diff(np.r_[opened, daily["close"]])).sum()
            profile = [
                (closed - opened) / normalizer,
                (high - low) / normalizer,
                (closed - opened) / motion if motion else 0,
                int(
                    np.digitize(
                        (closed - low) / (high - low) if high > low else 0.5, [1 / 3, 2 / 3]
                    )
                ),
                *self.daily_symbols[closing_session],
            ]
            if frequency == "hourly":
                preceding_raw = self.raw_lookup[int(locations[-2])]
                if not self.hour_known[preceding_raw]:
                    continue
                profile.extend(self.hour_symbols[preceding_raw])
                profile.extend(self.hour_symbols[closing_raw])
            self.profiles[week] = np.asarray(profile, dtype=np.float32)

    def snapshot(self, stamp):
        key = (
            pd.Timestamp(stamp).normalize().value
            if self.frequency == "daily"
            else pd.Timestamp(stamp).value
        )
        location = self.lookup.get(key)
        if location is None or location not in self.raw_lookup:
            return None
        completed = int(np.searchsorted(self.week_end_locations, location, side="right")) - 1
        if completed < 0 or self.week_ids[completed] not in self.profiles:
            return None
        week = int(self.weeks[location])
        expected = self.week_positions[week]
        first_session = int(self.timing[expected[0], 5])
        normalizer = self.daily_atr[first_session]
        if not np.isfinite(normalizer) or normalizer <= 0:
            return None
        observed = [int(i) for i in expected if i <= location and int(i) in self.raw_lookup]
        if len(observed) != int((expected <= location).sum()):
            return None
        rows = self.frame.iloc[[self.raw_lookup[i] for i in observed]]
        opened, closed = float(rows["open"].iloc[0]), float(rows["close"].iloc[-1])
        high, low = float(rows["high"].max()), float(rows["low"].min())
        motion = np.abs(np.diff(np.r_[opened, rows["close"]])).sum()
        current = [
            (closed - opened) / normalizer,
            (high - low) / normalizer,
            (closed - opened) / motion if motion else 0,
            self.minutes[observed].sum() / self.minutes[expected].sum(),
            int(location == expected[-1]),
        ]
        return np.r_[self.profiles[self.week_ids[completed]], current].astype(np.float32)
