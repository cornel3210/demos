from dataclasses import dataclass

import numpy as np
import pandas as pd

from .candle_states import CANDLE_NAMES, symbolic_bars
from .chart_features import CONFIGURATIONS, chart_features, shape_matrix, shape_names
from .data import read_prices
from .path_features import key, market_grid

WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday")


@dataclass
class WeekdayData:
    features: np.ndarray
    targets: np.ndarray
    timing: np.ndarray
    records: pd.DataFrame
    splits: dict
    names: list[str]
    excluded: dict


def instrument_features(raw, frequency, tail=None):
    calendar, clock, minutes, ends = market_grid(raw.timestamp, frequency)
    lookup = {stamp.value: i for i, stamp in enumerate(calendar)}
    positions = np.asarray([lookup.get(key(stamp, frequency), -1) for stamp in raw.timestamp])
    if (positions < 0).any():
        raise ValueError("Chart data includes off-schedule bars.")
    observed = raw if tail is None else raw.iloc[-tail:]
    observed_positions = positions[-len(observed) :]
    values, names = chart_features(observed, observed_positions)
    values = np.column_stack([values, clock[observed_positions, 6], clock[observed_positions, 3]])
    names += ["origin_weekday_bucket", "origin_session_bar_bucket"]
    complete = {}
    daily_context = None
    if frequency == "hourly":
        daily_rows, daily_sessions = [], []
        sessions = clock[positions, 5]
        for session in np.unique(sessions):
            rows = np.flatnonzero(sessions == session)
            expected = np.flatnonzero(clock[:, 5] == session)
            available = np.array_equal(positions[rows], expected)
            complete[int(session)] = available
            if available:
                frame = raw.iloc[rows]
                daily_rows.append(
                    {
                        "timestamp": pd.Timestamp(
                            frame.timestamp.iloc[0].tz_convert("America/New_York").date(), tz="UTC"
                        ),
                        "open": frame.open.iloc[0],
                        "high": frame.high.max(),
                        "low": frame.low.min(),
                        "close": frame.close.iloc[-1],
                    }
                )
                daily_sessions.append(int(session))
        if tail is not None:
            daily_rows, daily_sessions = daily_rows[-tail:], daily_sessions[-tail:]
        daily = pd.DataFrame(daily_rows)
        if len(daily) < 20:
            raise ValueError("Too few complete daily sessions for chart context.")
        symbols, _ = symbolic_bars(daily)
        shapes = shape_matrix(daily, np.asarray(daily_sessions))
        daily_values = np.column_stack([symbols, shapes, np.ones(len(daily))])
        daily_context = {session: daily_values[i] for i, session in enumerate(daily_sessions)}
        names += [
            *(f"daily_candle_{name}" for name in CANDLE_NAMES),
            *(f"daily_{name}" for name in shape_names()),
            "daily_context_known",
        ]
    return values, names, calendar, clock, minutes, ends, positions, complete, daily_context


def origin_features(raw, frequency, lookback=149):
    tail = lookback + 14 + 2 * max(config.radius for config in CONFIGURATIONS) + 6
    values, names, calendar, clock, minutes, ends, positions, complete, daily = instrument_features(
        raw, frequency, tail=tail
    )
    origin = len(raw) - 1
    if origin < lookback - 1:
        raise ValueError("Insufficient completed chart history.")
    location = positions[origin]
    target = location + 1
    if frequency == "hourly" and (
        not clock[location, 2] or not clock[target, 1] or clock[target, 4] != 2
    ):
        raise ValueError(
            "Opening-hour chart forecasts require the preceding session's completed closing bar."
        )
    vector = values[-1]
    if frequency == "hourly":
        session = int(clock[location, 5])
        if not complete.get(session, False):
            raise ValueError("Current closing session is incomplete; no candles are filled.")
        vector = np.r_[vector, daily[session]]
    timing = clock[target].copy()
    timing[0], timing[5] = 1, clock[target, 5] - clock[location, 5]
    gap = (calendar[target].date() - calendar[location].date()).days
    vector = np.r_[vector, min(gap, 6)]
    names = [*names, "calendar_gap_days_bucket"]
    return (
        vector,
        names,
        timing,
        calendar[target],
        ends[target],
        int(minutes[target]),
        ends[location],
    )


def prepare_weekdays(paths, frequency, lookback=149):
    if frequency not in ("daily", "hourly") or lookback < 149:
        raise ValueError("Weekday charts require daily/hourly data and at least 149 bars.")
    if not paths or len({p.stem for p in paths}) != len(paths):
        raise ValueError("Supply unique instrument files.")
    features, targets, timing, records = [], [], [], []
    names = None
    excluded = {"missing_next_bar": 0, "incomplete_closing_session": 0}
    for path in paths:
        raw = read_prices(path, frequency)
        values, names, calendar, clock, minutes, ends, positions, complete, daily = (
            instrument_features(raw, frequency)
        )
        symbols, _ = symbolic_bars(raw)
        for origin in range(lookback - 1, len(raw) - 1):
            location, next_location = positions[origin], positions[origin] + 1
            if frequency == "hourly" and (
                not clock[location, 2]
                or not clock[next_location, 1]
                or clock[next_location, 4] != 2
            ):
                continue
            if positions[origin + 1] != next_location:
                excluded["missing_next_bar"] += 1
                continue
            vector = values[origin]
            if frequency == "hourly":
                session = int(clock[location, 5])
                if not complete.get(session, False):
                    excluded["incomplete_closing_session"] += 1
                    continue
                vector = np.r_[vector, daily[session]]
            word = symbols[origin + 1, :3].astype(int)
            word[1] += 1
            times = clock[next_location].copy()
            times[0], times[5] = 1, clock[next_location, 5] - clock[location, 5]
            gap = (calendar[next_location].date() - calendar[location].date()).days
            features.append(np.r_[vector, min(gap, 6)])
            targets.append(word)
            timing.append(times)
            records.append(
                {
                    "instrument": path.stem,
                    "data_timestamp": raw.timestamp.iloc[origin],
                    "forecast_time": ends[location],
                    "target_timestamp": calendar[next_location],
                    "target_close": ends[next_location],
                    "weekday": int(times[6]),
                    "target_minutes": int(minutes[next_location]),
                }
            )
    if not records:
        raise ValueError("No complete chart forecast examples.")
    table = pd.DataFrame(records)
    dates = pd.to_datetime(table.target_timestamp, utc=True).dt.tz_localize(None)
    weeks = dates.dt.to_period("W-SUN").astype(str)
    unique = np.asarray(sorted(weeks.unique()))
    boundaries = [
        0,
        int(len(unique) * 0.60),
        int(len(unique) * 0.75),
        int(len(unique) * 0.85),
        len(unique),
    ]
    splits = {}
    for phase, start, end in zip(
        ("train", "validation", "calibration", "test"), boundaries[:-1], boundaries[1:]
    ):
        selected = unique[start : end - (phase != "test")]
        splits[phase] = np.flatnonzero(weeks.isin(selected))
    validation_weeks = unique[boundaries[1] : boundaries[2] - 1]
    middle = len(validation_weeks) // 2
    splits["search"] = np.flatnonzero(weeks.isin(validation_weeks[: max(0, middle - 1)]))
    splits["confirm"] = np.flatnonzero(weeks.isin(validation_weeks[middle:]))
    for phase in ("train", "search", "confirm", "calibration", "test"):
        for weekday in range(5):
            count = int((table.iloc[splits[phase]].weekday == weekday).sum())
            minimum = 128 if phase == "train" else 24
            if count < minimum:
                raise ValueError(
                    f"Too few {WEEKDAYS[weekday]} {phase} examples: {count}, need {minimum}."
                )
    for earlier, later in (
        ("train", "search"),
        ("search", "confirm"),
        ("confirm", "calibration"),
        ("calibration", "test"),
    ):
        if (
            table.iloc[splits[earlier]].target_close.max()
            >= table.iloc[splits[later]].forecast_time.min()
        ):
            raise ValueError("Chart labels cross an embargoed time boundary.")
    return WeekdayData(
        np.asarray(features, dtype=np.float32),
        np.asarray(targets, dtype=np.int64),
        np.asarray(timing, dtype=np.int16),
        table,
        splits,
        [*names, "calendar_gap_days_bucket"],
        excluded,
    )
