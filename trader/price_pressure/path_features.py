from dataclasses import dataclass

import exchange_calendars as xcals
import numpy as np
import pandas as pd

from .burst import BURST_FEATURE_NAMES
from .candle_states import CANDLE_NAMES, RECENT_NAMES, causal_atr, symbolic_bars
from .data import FEATURE_NAMES, read_prices
from .event_sessions import hourly_calendar
from .events import EVENT_BASE_NAMES
from .monday_context import MONDAY_NAMES, MondayContext, monday_target
from .pipeline import prepare_panels
from .trend import QUANTIZED_TREND_FEATURE_NAMES, make_trend_features
from .weekly_context import WeeklyContext, weekly_names

HISTORY_NAMES = [
    "history_short_return",
    "history_medium_return",
    "history_full_return",
    "history_short_volatility",
    "history_medium_volatility",
    "history_full_volatility",
    "history_high_distance_atr",
    "history_low_distance_atr",
    "history_position_fraction",
]
CURRENT_NAMES = [
    "current_day_gap_atr",
    "current_day_return_atr",
    "current_day_range_atr",
    "current_day_upside_atr",
    "current_day_downside_atr",
    "current_day_efficiency",
    "current_day_elapsed_fraction",
    "opening_update_known",
]
PROFILE_FIELDS = [
    "gap_atr",
    "return_atr",
    "range_atr",
    "efficiency",
    *(f"bar_{i}_{field}" for i in range(1, 8) for field in CANDLE_NAMES[:3]),
    *(f"bar_{i}_known" for i in range(1, 8)),
]


def feature_names(frequency, calendar_context=True, target_scope="all"):
    names = [
        *(name for name in EVENT_BASE_NAMES if name not in FEATURE_NAMES),
        *CANDLE_NAMES,
        *HISTORY_NAMES,
        *RECENT_NAMES,
    ]
    if frequency == "hourly":
        names += [
            *CURRENT_NAMES,
            *(
                f"day_{lag}_{field}"
                for lag in range(1, 6 if target_scope == "monday" else 23)
                for field in PROFILE_FIELDS
            ),
        ]
    if calendar_context:
        names += [*weekly_names(frequency), "origin_weekday_bucket", "origin_session_bar_bucket"]
    if target_scope == "monday":
        names += MONDAY_NAMES
    return names


def scoped_profile(profile, target_scope):
    if profile is not None and target_scope == "monday":
        return profile[: len(CURRENT_NAMES) + 5 * len(PROFILE_FIELDS)]
    return profile


def context_indices(names, frequency, context, weekly=True, monday_history=True):
    weekly_columns = {name for name in names if name.startswith("calendar_week_")}
    monday_columns = {name for name in names if name.startswith("monday_lag_")}
    if frequency == "daily":
        return np.array(
            [
                i
                for i, name in enumerate(names)
                if (context or name not in BURST_FEATURE_NAMES)
                and (weekly or name not in weekly_columns)
                and (monday_history or name not in monday_columns)
            ]
        )
    return np.array(
        [
            i
            for i, name in enumerate(names)
            if (
                not (name.startswith("day_") and name.split("_")[1].isdigit())
                or int(name.split("_")[1]) <= context
            )
            and (weekly or name not in weekly_columns)
            and (monday_history or name not in monday_columns)
        ]
    )


def market_grid(stamps, frequency):
    stamps = pd.DatetimeIndex(pd.to_datetime(stamps, utc=True))
    begin, end = (
        (stamps[0] - pd.Timedelta(days=7)).date(),
        (stamps[-1] + pd.Timedelta(days=60)).date(),
    )
    if frequency == "hourly":
        index, values = hourly_calendar(begin, end)
        durations = values[:, 4] * 30
        ends = index + pd.to_timedelta(durations, unit="m")
        return index, values, durations, ends
    calendar = xcals.get_calendar("XNYS", start=begin, end=end)
    dates, values, durations, ends = [], [], [], []
    for ordinal, session in enumerate(calendar.sessions):
        date = pd.Timestamp(pd.Timestamp(session).date(), tz="UTC")
        opened, closed = calendar.session_open(session), calendar.session_close(session)
        minutes = int((closed - opened).total_seconds() / 60)
        dates.append(date)
        values.append([0, 1, 1, 0, 0, ordinal, date.weekday(), int(minutes < 390)])
        durations.append(minutes)
        ends.append(closed)
    return (
        pd.DatetimeIndex(dates),
        np.array(values, dtype=np.int64),
        np.array(durations),
        pd.DatetimeIndex(ends),
    )


def key(stamp, frequency):
    stamp = pd.Timestamp(stamp)
    return (stamp.normalize() if frequency == "daily" else stamp).value


class SessionProfiles:
    def __init__(
        self, frame, calendar, timing, ends, available_day_atr=False, strict_current_prefix=False
    ):
        self.strict_current_prefix = strict_current_prefix
        self.frame, self.calendar, self.timing, self.ends = frame, calendar, timing, ends
        self.lookup = {stamp.value: i for i, stamp in enumerate(calendar)}
        self.raw_lookup = {stamp.value: i for i, stamp in enumerate(frame["timestamp"])}
        self.closing_stamps = {}
        for stamp, session in zip(calendar, timing[:, 5]):
            self.closing_stamps[int(session)] = stamp
        self.symbols, self.symbols_known = symbolic_bars(frame)
        self.positions = {}
        for i, stamp in enumerate(frame["timestamp"]):
            location = self.lookup.get(stamp.value)
            if location is not None:
                self.positions.setdefault(int(timing[location, 5]), []).append(i)
        ordinals = sorted(self.positions)
        aggregate = pd.DataFrame(
            index=np.arange(timing[:, 5].min(), timing[:, 5].max() + 1),
            columns=["open", "high", "low", "close"],
            dtype=float,
        )
        self.complete = {}
        for ordinal in ordinals:
            positions = self.positions[ordinal]
            rows = frame.iloc[positions]
            expected = calendar[timing[:, 5] == ordinal]
            complete = (
                pd.DatetimeIndex(rows["timestamp"]).as_unit("ns").equals(expected.as_unit("ns"))
            )
            self.complete[ordinal] = complete
            if complete:
                aggregate.loc[ordinal] = [
                    rows["open"].iloc[0],
                    rows["high"].max(),
                    rows["low"].min(),
                    rows["close"].iloc[-1],
                ]
        previous = aggregate["close"].shift(1)
        true_range = pd.concat(
            [
                aggregate["high"] - aggregate["low"],
                (aggregate["high"] - previous).abs(),
                (aggregate["low"] - previous).abs(),
            ],
            axis=1,
        ).max(axis=1, skipna=False)
        self.atr = true_range.rolling(14).mean()
        if available_day_atr:
            self.atr = causal_atr(aggregate.dropna()).reindex(aggregate.index).ffill()
        self.daily = aggregate
        self.profiles = {}
        for ordinal in ordinals:
            normalizer = self.atr.get(ordinal - 1, np.nan)
            if not self.complete[ordinal] or not np.isfinite(normalizer) or normalizer <= 0:
                continue
            rows = frame.iloc[self.positions[ordinal]]
            opened = float(rows["open"].iloc[0])
            close_path = rows["close"].to_numpy()
            changes = np.diff(np.r_[opened, close_path])
            total_motion = np.abs(changes).sum()
            previous_close = self.closing_price(ordinal - 1)
            if previous_close is None:
                continue
            relative = np.zeros((7, 3))
            known = np.zeros(7)
            for stamp in rows["timestamp"]:
                bar_index = timing[self.lookup[stamp.value], 3]
                relative[bar_index] = self.symbols[self.raw_lookup[stamp.value], :3]
                known[bar_index] = 1
            self.profiles[ordinal] = np.r_[
                (opened - previous_close) / normalizer,
                (close_path[-1] - opened) / normalizer,
                (rows["high"].max() - rows["low"].min()) / normalizer,
                (close_path[-1] - opened) / total_motion if total_motion else 0,
                relative.flatten(),
                known,
            ]

    def closing_price(self, session):
        stamp = self.closing_stamps.get(session)
        position = self.raw_lookup.get(stamp.value) if stamp is not None else None
        return float(self.frame["close"].iloc[position]) if position is not None else None

    def snapshot(self, stamp, opening_price=None, required_days=22):
        if not 0 <= required_days <= 22:
            raise ValueError("Completed-day context must contain 0 through 22 profiles.")
        location = self.lookup.get(pd.Timestamp(stamp).value)
        if location is None:
            return None
        ordinal = int(self.timing[location, 5])
        latest_complete = ordinal if self.timing[location, 2] else ordinal - 1
        if any(latest_complete - lag not in self.profiles for lag in range(required_days)):
            return None
        if opening_price is not None:
            if not self.timing[location, 2]:
                raise ValueError(
                    "An opening-price update requires the preceding session's final bar."
                )
            normalizer = float(self.atr.loc[ordinal])
            previous_close = self.closing_price(ordinal)
            if previous_close is None:
                return None
            current = [(opening_price - previous_close) / normalizer, 0, 0, 0, 0, 0, 0, 1]
        else:
            normalizer = self.atr.get(ordinal - 1, np.nan)
            if not np.isfinite(normalizer) or normalizer <= 0:
                return None
            raw_index = self.raw_lookup[pd.Timestamp(stamp).value]
            positions = [i for i in self.positions[ordinal] if i <= raw_index]
            rows = self.frame.iloc[positions]
            opened, closed = float(rows["open"].iloc[0]), float(rows["close"].iloc[-1])
            previous_close = self.closing_price(ordinal - 1)
            if previous_close is None:
                return None
            changes = np.diff(np.r_[opened, rows["close"].to_numpy()])
            motion = np.abs(changes).sum()
            session_locations = np.flatnonzero(self.timing[:, 5] == ordinal)
            if self.strict_current_prefix and any(
                self.calendar[i].value not in self.raw_lookup
                for i in session_locations
                if i <= location
            ):
                return None
            elapsed = (self.ends[location] - self.calendar[session_locations[0]]).total_seconds()
            length = (
                self.ends[session_locations[-1]] - self.calendar[session_locations[0]]
            ).total_seconds()
            current = [
                (opened - previous_close) / normalizer,
                (closed - opened) / normalizer,
                (rows["high"].max() - rows["low"].min()) / normalizer,
                (rows["high"].max() - closed) / normalizer,
                (closed - rows["low"].min()) / normalizer,
                (closed - opened) / motion if motion else 0,
                elapsed / length,
                0,
            ]
        return np.r_[
            current,
            *(
                self.profiles.get(latest_complete - lag, np.zeros(len(PROFILE_FIELDS)))
                for lag in range(22)
            ),
        ]


def origin_vector(
    values,
    closes,
    atr,
    profiles=None,
    opening_price=None,
    lookback=149,
    symbols=None,
    calendar_context=None,
):
    indices = [
        QUANTIZED_TREND_FEATURE_NAMES.index(name)
        for name in EVENT_BASE_NAMES
        if name not in FEATURE_NAMES
    ]
    if symbols is None or len(symbols) < 5:
        raise ValueError("Qualitative forecasting requires five observed candle states.")
    history = closes[-lookback:]
    if len(history) != lookback:
        raise ValueError("Forecast requires the full saved lookback.")
    reference = float(history[-1] if opening_price is None else opening_price)
    returns = np.diff(np.log(history))
    low, high = history.min(), history.max()
    summary = [
        *(returns[-n:].sum() for n in (5, 20, lookback - 1)),
        *(returns[-n:].std() for n in (5, 20, lookback - 1)),
        (high - reference) / atr,
        (reference - low) / atr,
        (reference - low) / (high - low) if high > low else 0.5,
    ]
    recent = np.concatenate([symbols[-lag - 1, :3] for lag in range(1, 5)])
    vector = np.r_[
        values[indices],
        symbols[-1],
        summary,
        recent,
        [] if profiles is None else profiles,
        [] if calendar_context is None else calendar_context,
    ].astype(np.float32)
    if not np.isfinite(vector).all():
        raise ValueError("Nonfinite rolling forecast inputs.")
    return vector


@dataclass
class PathData:
    features: np.ndarray
    targets: np.ndarray
    valid: np.ndarray
    timing: np.ndarray
    records: pd.DataFrame
    splits: dict
    names: list[str]
    excluded: dict


def prepare_paths(paths, frequency, lookback=149, target_scope="all"):
    if lookback < 21:
        raise ValueError("Rolling forecast lookback must be at least 21 bars.")
    if target_scope not in ("all", "monday"):
        raise ValueError("Unknown forecast target scope.")
    horizon = 1 if target_scope == "monday" else 15 if frequency == "daily" else 7
    panels = prepare_panels(
        paths,
        frequency,
        lookback,
        [horizon],
        feature_builder=lambda frame: make_trend_features(
            frame, frequency, include_indicators=True
        ),
        target_builder=lambda frame: np.zeros((len(frame), 1), dtype=np.float32),
    )
    if target_scope == "monday":
        for panel in panels:
            panel.splits = {
                "train": np.arange(lookback - 1, len(panel.aligned) - 1),
                "validation": np.array([], dtype=int),
                "calibration": np.array([], dtype=int),
                "test": np.array([], dtype=int),
            }
    x, y, masks, times, records = [], [], [], [], []
    splits = {name: [] for name in panels[0].splits}
    excluded = {
        "missing_session_profiles": 0,
        "missing_weekly_context": 0,
        "off_schedule_or_missing_future_bars": 0,
        **(
            {"outside_monday_scope": 0, "missing_monday_history": 0}
            if target_scope == "monday"
            else {}
        ),
    }
    for path, panel in zip(paths, panels):
        stamps = pd.DatetimeIndex(panel.aligned["timestamp"])
        raw = read_prices(path, frequency)
        calendar, timing, _minutes, ends = market_grid(raw["timestamp"], frequency)
        lookup = {stamp.value: i for i, stamp in enumerate(calendar)}
        profiles = (
            SessionProfiles(
                raw, calendar, timing, ends, available_day_atr=True, strict_current_prefix=True
            )
            if frequency == "hourly"
            else None
        )
        weekly = WeeklyContext(raw, frequency, calendar, timing, _minutes, ends)
        mondays = MondayContext(raw, frequency) if target_scope == "monday" else None
        closes, atr = panel.aligned["close"].to_numpy(), panel.aligned["atr"].to_numpy()
        symbols, _known = symbolic_bars(panel.aligned)
        for split, origins in panel.splits.items():
            for origin in origins:
                location = lookup.get(key(stamps[origin], frequency))
                if location is None:
                    excluded["off_schedule_or_missing_future_bars"] += 1
                    continue
                if target_scope == "monday" and not monday_target(timing[location + 1], frequency):
                    excluded["outside_monday_scope"] += 1
                    continue
                monday_vector = mondays.snapshot(stamps[origin]) if mondays else None
                if mondays and monday_vector is None:
                    excluded["missing_monday_history"] += 1
                    continue
                weekly_vector = weekly.snapshot(stamps[origin])
                if weekly_vector is None:
                    excluded["missing_weekly_context"] += 1
                    continue
                future_locations = np.arange(location + 1, location + horizon + 1)
                clock = timing[future_locations].copy()
                clock[:, 0] = np.arange(1, horizon + 1)
                clock[:, 5] -= timing[location, 5]
                valid = (
                    np.ones(horizon, dtype=bool)
                    if frequency == "daily"
                    else (timing[future_locations, 5] == timing[future_locations[0], 5])
                )
                actual = stamps[origin + 1 : origin + horizon + 1]
                expected = calendar[future_locations]
                if any(
                    key(actual[h], frequency) != expected[h].value for h in np.flatnonzero(valid)
                ):
                    excluded["off_schedule_or_missing_future_bars"] += 1
                    continue
                updates = (
                    (False, True)
                    if frequency == "hourly" and timing[location, 2] and target_scope == "all"
                    else (False,)
                )
                for opening_update in updates:
                    opening_price = (
                        float(panel.aligned["open"].iloc[origin + 1]) if opening_update else None
                    )
                    profile = (
                        profiles.snapshot(
                            stamps[origin],
                            opening_price,
                            required_days=5 if target_scope == "monday" else 22,
                        )
                        if profiles
                        else None
                    )
                    if profiles and profile is None:
                        excluded["missing_session_profiles"] += 1
                        continue
                    profile = scoped_profile(profile, target_scope)
                    reference = float(closes[origin] if opening_price is None else opening_price)
                    vector = origin_vector(
                        panel.features[origin],
                        closes[: origin + 1],
                        atr[origin],
                        profile,
                        opening_price,
                        lookback,
                        symbols[: origin + 1],
                        np.r_[
                            weekly_vector,
                            timing[location, 6],
                            timing[location, 3],
                            [] if monday_vector is None else monday_vector,
                        ],
                    )
                    targets = symbols[origin + 1 : origin + horizon + 1, :3].astype(np.int64)
                    targets[:, 1] += 1
                    index = len(x)
                    x.append(vector)
                    y.append(targets)
                    masks.append(valid.copy())
                    times.append(clock.copy())
                    splits[split].append(index)
                    forecast_time = expected[0] if opening_update else ends[location]
                    records.append(
                        {
                            "instrument": panel.name,
                            "origin": int(origin),
                            "timestamp": forecast_time,
                            "data_timestamp": stamps[origin],
                            "origin_price": reference,
                            "origin_atr": float(atr[origin]),
                            "opening_update": opening_update,
                            "last_target": ends[future_locations[np.flatnonzero(valid)[-1]]],
                            "target_timestamp": expected[0],
                        }
                    )
    if not x:
        raise ValueError("No complete, calendar-aligned rolling forecast examples.")
    data = PathData(
        np.array(x, dtype=np.float32),
        np.array(y, dtype=np.int64),
        np.array(masks),
        np.array(times),
        pd.DataFrame(records),
        {name: np.array(indices, dtype=int) for name, indices in splits.items()},
        feature_names(frequency, target_scope=target_scope),
        excluded,
    )
    if target_scope == "monday":
        dates = pd.to_datetime(data.records["target_timestamp"], utc=True).dt.normalize()
        mondays = pd.DatetimeIndex(sorted(dates.unique()))
        boundaries = [
            0,
            int(len(mondays) * 0.60),
            int(len(mondays) * 0.75),
            int(len(mondays) * 0.85),
            len(mondays),
        ]
        data.splits = {
            name: np.flatnonzero(dates.isin(mondays[start:end]))
            for name, start, end in zip(
                ("train", "validation", "calibration", "test"), boundaries[:-1], boundaries[1:]
            )
        }
    for name, minimum in (("train", 128), ("validation", 64), ("calibration", 64), ("test", 64)):
        if len(data.splits[name]) < minimum:
            raise ValueError(
                f"Insufficient {name} rolling examples: need {minimum}, got {len(data.splits[name])}; "
                f"split counts: { {split: len(rows) for split, rows in data.splits.items()} }; "
                f"excluded: {data.excluded}."
            )
    return data
