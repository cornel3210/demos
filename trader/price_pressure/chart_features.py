from dataclasses import dataclass

import numpy as np
import pandas as pd

from .candle_states import CANDLE_NAMES, causal_atr, symbolic_bars

BASIC_NAMES = [
    *CANDLE_NAMES,
    *(f"recent_{lag}_{field}" for lag in range(1, 5) for field in CANDLE_NAMES[:3]),
    *(
        f"history_{span}_{field}"
        for span in (5, 20, 60, 149)
        for field in ("return_atr", "range_atr", "position_fraction")
    ),
    "history_gap_known",
]
SHAPE_FIELDS = [
    "complete_window_known",
    "geometry_known",
    "level_known",
    "upper_distance_atr",
    "lower_distance_atr",
    "width_atr",
    "upper_slope_atr",
    "lower_slope_atr",
    "fit_error_atr",
    "compression_fraction",
    "upper_touches_fraction",
    "lower_touches_fraction",
    "ascending_triangle_known",
    "descending_triangle_known",
    "symmetric_triangle_known",
    "rising_wedge_known",
    "falling_wedge_known",
    "double_top_setup_known",
    "double_bottom_setup_known",
    "head_shoulders_setup_known",
    "inverse_head_shoulders_setup_known",
    "reversal_confirmed_direction",
    "breakout_up_known",
    "breakout_down_known",
    "retest_up_known",
    "retest_down_known",
    "failed_up_known",
    "failed_down_known",
    "rejection_up_known",
    "rejection_down_known",
    "event_age_fraction",
]
LEVEL_FIELDS = {
    "complete_window_known",
    "geometry_known",
    "level_known",
    "upper_distance_atr",
    "lower_distance_atr",
    "width_atr",
    "upper_touches_fraction",
    "lower_touches_fraction",
    "breakout_up_known",
    "breakout_down_known",
    "retest_up_known",
    "retest_down_known",
    "failed_up_known",
    "failed_down_known",
    "rejection_up_known",
    "rejection_down_known",
    "event_age_fraction",
}


@dataclass(frozen=True)
class ShapeConfig:
    name: str
    radius: int
    tolerance_atr: float


CONFIGURATIONS = (ShapeConfig("fast", 2, 0.2), ShapeConfig("strict", 4, 0.35))
WINDOWS = (20, 60, 120)


def shape_names():
    return [
        f"shape_{config.name}_{window}_{field}"
        for config in CONFIGURATIONS
        for window in WINDOWS
        for field in SHAPE_FIELDS
    ]


def confirmed_pivots(high, low, positions, radius):
    high_series, low_series = pd.Series(high), pd.Series(low)
    high_candidate, low_candidate = high_series.shift(radius), low_series.shift(radius)
    contiguous = pd.Series(positions).diff(2 * radius) == 2 * radius
    highs = (
        (high_candidate > high_series.shift(radius + 1).rolling(radius).max())
        & (high_candidate > high_series.rolling(radius).max())
        & contiguous
    ).to_numpy()
    lows = (
        (low_candidate < low_series.shift(radius + 1).rolling(radius).min())
        & (low_candidate < low_series.rolling(radius).min())
        & contiguous
    ).to_numpy()
    return np.flatnonzero(highs), np.flatnonzero(lows)


def boundary(indices, values, now):
    if len(indices) < 2:
        return None
    x, y = indices[-5:].astype(float), values[indices[-5:]]
    slopes = [(y[j] - y[i]) / (x[j] - x[i]) for i in range(len(x)) for j in range(i + 1, len(x))]
    slope = float(np.median(slopes))
    intercept = float(np.median(y - slope * x))
    error = float(np.median(np.abs(y - (intercept + slope * x))))
    return intercept + slope * now, slope, error


def touches(values, line, slope, now, tolerance):
    expected = line + slope * (np.arange(now - len(values) + 1, now + 1) - now)
    selected = np.flatnonzero(np.abs(values - expected) <= tolerance)
    count, previous = 0, -3
    for index in selected:
        if index - previous >= 3:
            count += 1
            previous = index
    return min(count, 6) / 6


def reversal_patterns(high, low, close, highs, lows, tolerance, atr):
    top = bottom = shoulders = inverse = False
    confirmed = 0
    if len(highs) >= 2:
        a, b = highs[-2:]
        neck = float(low[a : b + 1].min())
        top = (
            b - a >= 4
            and abs(high[a] - high[b]) <= tolerance
            and min(high[a], high[b]) - neck >= 0.5 * atr
        )
        if top and close < neck - 0.1 * atr:
            confirmed = -1
    if len(lows) >= 2:
        a, b = lows[-2:]
        neck = float(high[a : b + 1].max())
        bottom = (
            b - a >= 4
            and abs(low[a] - low[b]) <= tolerance
            and neck - max(low[a], low[b]) >= 0.5 * atr
        )
        if bottom and close > neck + 0.1 * atr:
            confirmed = 1
    if len(highs) >= 3:
        a, b, c = highs[-3:]
        neck = (float(low[a : b + 1].min()) + float(low[b : c + 1].min())) / 2
        shoulders = (
            abs(high[a] - high[c]) <= tolerance and high[b] - max(high[a], high[c]) >= 0.5 * atr
        )
        if shoulders and close < neck - 0.1 * atr:
            confirmed = -1
    if len(lows) >= 3:
        a, b, c = lows[-3:]
        neck = (float(high[a : b + 1].max()) + float(high[b : c + 1].max())) / 2
        inverse = abs(low[a] - low[c]) <= tolerance and min(low[a], low[c]) - low[b] >= 0.5 * atr
        if inverse and close > neck + 0.1 * atr:
            confirmed = 1
    return top, bottom, shoulders, inverse, confirmed


def shape_matrix(frame, positions=None):
    high, low, close = [frame[field].to_numpy(dtype=float) for field in ("high", "low", "close")]
    positions = np.arange(len(frame)) if positions is None else np.asarray(positions)
    atr = causal_atr(frame).to_numpy()
    output = np.zeros((len(frame), len(shape_names())), dtype=np.float32)
    width = len(SHAPE_FIELDS)
    for ci, config in enumerate(CONFIGURATIONS):
        high_events, low_events = confirmed_pivots(high, low, positions, config.radius)
        for wi, window in enumerate(WINDOWS):
            start_column = (ci * len(WINDOWS) + wi) * width
            previous_upper = previous_lower = None
            event_direction, event_level, event_origin = 0, 0.0, -1
            for now in range(window - 1, len(frame)):
                start = now - window + 1
                if positions[now] - positions[start] != window - 1 or not np.isfinite(atr[now]):
                    previous_upper = previous_lower = None
                    event_direction = 0
                    continue
                normalizer = atr[now]
                tolerance = normalizer * config.tolerance_atr
                hp = (
                    high_events[
                        np.searchsorted(high_events, start + config.radius) : np.searchsorted(
                            high_events, now, side="right"
                        )
                    ]
                    - config.radius
                )
                lp = (
                    low_events[
                        np.searchsorted(low_events, start + config.radius) : np.searchsorted(
                            low_events, now, side="right"
                        )
                    ]
                    - config.radius
                )
                upper, lower = boundary(hp, high, now), boundary(lp, low, now)
                geometry = upper is not None and lower is not None
                current_upper = (
                    upper if upper is not None else (high[hp[-1]], 0.0, 0.0) if len(hp) else None
                )
                current_lower = (
                    lower if lower is not None else (low[lp[-1]], 0.0, 0.0) if len(lp) else None
                )
                level = current_upper is not None and current_lower is not None
                full_range = float(high[start : now + 1].max() - low[start : now + 1].min())
                recent = max(4, window // 4)
                compression = float(
                    high[now - recent + 1 : now + 1].max() - low[now - recent + 1 : now + 1].min()
                ) / max(full_range, 1e-10)
                u, us, ue = current_upper if current_upper else (close[now], 0, 0)
                l, ls, le = current_lower if current_lower else (close[now], 0, 0)
                fitted_width = u - l
                initial_width = fitted_width - (us - ls) * (window - 1)
                shrinking = (
                    geometry
                    and fitted_width > 0
                    and initial_width > 0
                    and fitted_width / initial_width < 0.8
                )
                clean = (
                    geometry and max(ue, le) <= 0.5 * normalizer and len(hp) >= 3 and len(lp) >= 3
                )
                upper_flat, lower_flat = (
                    abs(us) * window <= 0.3 * normalizer,
                    abs(ls) * window <= 0.3 * normalizer,
                )
                upper_up, lower_up = us * window > 0.4 * normalizer, ls * window > 0.4 * normalizer
                upper_down, lower_down = (
                    us * window < -0.4 * normalizer,
                    ls * window < -0.4 * normalizer,
                )
                ascending = clean and shrinking and upper_flat and lower_up
                descending = clean and shrinking and lower_flat and upper_down
                symmetric = clean and shrinking and upper_down and lower_up
                rising = clean and shrinking and upper_up and lower_up
                falling = clean and shrinking and upper_down and lower_down
                top, bottom, shoulders, inverse, reversal = reversal_patterns(
                    high, low, close[now], hp, lp, tolerance, normalizer
                )
                breakout_up = breakout_down = failed_up = failed_down = retest_up = retest_down = (
                    False
                )
                rejection_up = rejection_down = False
                if event_direction and now - event_origin > 5:
                    event_direction = 0
                if event_direction and now > event_origin:
                    failed_up = event_direction == 1 and close[now] < event_level - tolerance
                    failed_down = event_direction == -1 and close[now] > event_level + tolerance
                    retest_up = (
                        event_direction == 1
                        and abs(low[now] - event_level) <= tolerance
                        and close[now] > event_level
                    )
                    retest_down = (
                        event_direction == -1
                        and abs(high[now] - event_level) <= tolerance
                        and close[now] < event_level
                    )
                    if failed_up or failed_down:
                        event_direction = 0
                prior_atr = atr[now - 1]
                if previous_upper is not None and np.isfinite(prior_atr):
                    boundary_now = previous_upper[0] + previous_upper[1]
                    breakout_up = (
                        close[now] > boundary_now + 0.15 * prior_atr
                        and close[now - 1] <= previous_upper[0] + 0.15 * prior_atr
                    )
                    rejection_up = (
                        high[now] >= boundary_now - tolerance
                        and close[now] < boundary_now - tolerance
                    )
                    failed_up |= high[now] > boundary_now + tolerance and close[now] < boundary_now
                    if breakout_up:
                        event_direction, event_level, event_origin = 1, boundary_now, now
                if previous_lower is not None and np.isfinite(prior_atr):
                    boundary_now = previous_lower[0] + previous_lower[1]
                    breakout_down = (
                        close[now] < boundary_now - 0.15 * prior_atr
                        and close[now - 1] >= previous_lower[0] - 0.15 * prior_atr
                    )
                    rejection_down = (
                        low[now] <= boundary_now + tolerance
                        and close[now] > boundary_now + tolerance
                    )
                    failed_down |= low[now] < boundary_now - tolerance and close[now] > boundary_now
                    if breakout_down:
                        event_direction, event_level, event_origin = -1, boundary_now, now
                output[now, start_column : start_column + width] = [
                    1,
                    geometry,
                    level,
                    np.clip((u - close[now]) / normalizer, -8, 8),
                    np.clip((close[now] - l) / normalizer, -8, 8),
                    np.clip(fitted_width / normalizer, -8, 8),
                    np.clip(us * window / normalizer, -8, 8),
                    np.clip(ls * window / normalizer, -8, 8),
                    np.clip(max(ue, le) / normalizer, 0, 8),
                    compression,
                    touches(high[start : now + 1], u, us, now, tolerance) if current_upper else 0,
                    touches(low[start : now + 1], l, ls, now, tolerance) if current_lower else 0,
                    ascending,
                    descending,
                    symmetric,
                    rising,
                    falling,
                    top,
                    bottom,
                    shoulders,
                    inverse,
                    reversal,
                    breakout_up,
                    breakout_down,
                    retest_up,
                    retest_down,
                    failed_up,
                    failed_down,
                    rejection_up,
                    rejection_down,
                    min(max(now - event_origin, 0), 5) / 5 if event_direction else 0,
                ]
                previous_upper, previous_lower = current_upper, current_lower
    return output


def chart_features(frame, positions=None):
    positions = np.arange(len(frame)) if positions is None else np.asarray(positions)
    symbols, _ = symbolic_bars(frame)
    basic = np.zeros((len(frame), len(BASIC_NAMES)), dtype=np.float32)
    basic[:, : len(CANDLE_NAMES)] = symbols
    column = len(CANDLE_NAMES)
    for lag in range(1, 5):
        basic[lag:, column : column + 3] = symbols[:-lag, :3]
        column += 3
    atr = causal_atr(frame)
    for span in (5, 20, 60, 149):
        high, low = (
            frame["high"].rolling(span, min_periods=span).max(),
            frame["low"].rolling(span, min_periods=span).min(),
        )
        values = np.column_stack(
            [
                (frame["close"] - frame["close"].shift(span - 1)) / atr,
                (high - low) / atr,
                (frame["close"] - low) / (high - low).clip(lower=1e-10),
            ]
        )
        basic[:, column : column + 3] = np.nan_to_num(values, nan=0)
        column += 3
    basic[148:, -1] = positions[148:] - positions[:-148] != 148
    result = np.column_stack([basic, shape_matrix(frame, positions)]).astype(np.float32)
    if not np.isfinite(result).all():
        raise ValueError("Nonfinite chart geometry.")
    return result, [*BASIC_NAMES, *shape_names()]


def family_columns(names, family):
    if family == "candles":
        return np.asarray(
            [i for i, name in enumerate(names) if not name.startswith(("shape_", "daily_shape_"))]
        )
    if family not in ("levels", "fast", "strict", "multiscale"):
        raise ValueError("Unknown chart-feature hypothesis.")
    selected = []
    for i, name in enumerate(names):
        if not name.startswith(("shape_", "daily_shape_")):
            selected.append(i)
            continue
        daily = name.startswith("daily_")
        base = name.removeprefix("daily_")
        _, config, window, field = base.split("_", 3)
        if (
            family == "levels"
            and not daily
            and field in LEVEL_FIELDS
            or family == "fast"
            and not daily
            and config == "fast"
            and int(window) <= 60
            or family == "strict"
            and not daily
            and config == "strict"
            or family == "multiscale"
        ):
            selected.append(i)
    return np.asarray(selected, dtype=int)
