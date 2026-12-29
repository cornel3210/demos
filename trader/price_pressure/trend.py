from dataclasses import dataclass

import numpy as np
import pandas as pd

from .burst import BURST_FEATURE_NAMES, BurstConfig, make_burst_features
from .data import FEATURE_NAMES, make_features
from .indicators import INDICATOR_FEATURE_NAMES, IndicatorConfig, make_indicator_features

SCALES = ("local", "day", "week", "month", "year")
DAILY_SPANS = {"week": 5, "month": 21, "year": 252}
PIVOT_RADII = {"local": 2, "day": 3, "week": 2, "month": 5, "year": 21}
SCALE_FIELDS = (
    "deviation_atr",
    "ma_slope_atr",
    "residual_velocity_atr",
    "residual_acceleration_atr",
    "crossing_rate_20",
    "bars_since_crossing",
    "hh",
    "hl",
    "lh",
    "ll",
    "structure_known",
    "structure_direction",
    "support_distance_atr",
    "resistance_distance_atr",
    "structure_break",
)
SPEED_FEATURES = (
    "price_velocity_atr",
    "price_acceleration_atr",
    "price_velocity_atr_per_clock_hour",
    "speed_burst_ratio",
)
LEGACY_TREND_FEATURE_NAMES = [
    *FEATURE_NAMES,
    *SPEED_FEATURES,
    *(f"{scale}_{field}" for scale in SCALES for field in SCALE_FIELDS),
]
PARENT_FEATURE_NAMES = (
    "parent_trend_direction",
    "parent_trend_speed_atr",
    "parent_trend_acceleration_atr",
    "parent_ma_deviation_atr",
    "parent_residual_velocity_atr",
    "parent_residual_acceleration_atr",
    "parent_oscillation_position_z",
    "parent_crossing_rate_20",
    "parent_phase_sin",
    "parent_phase_cos",
    "parent_phase_known",
)
MONTH_FEATURE_NAMES = (
    "month_ma_trend_direction",
    "month_ma_speed_atr",
    "month_ma_acceleration_atr",
    "month_phase_sin",
    "month_phase_cos",
    "month_phase_known",
)
PARENT_TREND_FEATURE_NAMES = [
    *LEGACY_TREND_FEATURE_NAMES,
    *PARENT_FEATURE_NAMES,
    *MONTH_FEATURE_NAMES,
]
TREND_FEATURE_NAMES = [*PARENT_TREND_FEATURE_NAMES, *BURST_FEATURE_NAMES]
QUANTIZED_TREND_FEATURE_NAMES = [*TREND_FEATURE_NAMES, *INDICATOR_FEATURE_NAMES]
MOVE_NAMES = ("down", "none", "up")


def confirmed_structure(frame: pd.DataFrame, radius: int) -> pd.DataFrame:
    high, low = frame["high"], frame["low"]
    high_candidate, low_candidate = high.shift(radius), low.shift(radius)
    high_event = high_candidate.where(
        (high_candidate > high.shift(radius + 1).rolling(radius).max())
        & (high_candidate > high.rolling(radius).max())
    )
    low_event = low_candidate.where(
        (low_candidate < low.shift(radius + 1).rolling(radius).min())
        & (low_candidate < low.rolling(radius).min())
    )
    previous_high = high_event.dropna().shift(1).reindex(frame.index).ffill()
    previous_low = low_event.dropna().shift(1).reindex(frame.index).ffill()
    last_high, last_low = high_event.ffill(), low_event.ffill()
    known = previous_high.notna() & previous_low.notna()
    hh, hl = last_high > previous_high, last_low > previous_low
    lh, ll = last_high < previous_high, last_low < previous_low
    direction = pd.Series(0.0, index=frame.index)
    direction.loc[known & hh & hl] = 1
    direction.loc[known & lh & ll] = -1
    return pd.DataFrame(
        {
            "hh": hh.astype(float),
            "hl": hl.astype(float),
            "lh": lh.astype(float),
            "ll": ll.astype(float),
            "structure_known": known.astype(float),
            "structure_direction": direction,
            "support": last_low,
            "resistance": last_high,
        }
    )


def completed_daily_context(frame: pd.DataFrame) -> tuple[pd.DataFrame, np.ndarray]:
    # US-equity hourly bars are session-start timestamps. Same-session daily
    # aggregates are never exposed to an hourly forecast, even at the last bar.
    sessions = frame["timestamp"].dt.tz_convert("America/New_York").dt.date
    daily = frame.groupby(sessions, sort=True).agg(
        open=("open", "first"), high=("high", "max"), low=("low", "min"), close=("close", "last")
    )
    dates = np.array(daily.index, dtype="datetime64[D]")
    lookup = np.searchsorted(dates, np.array(sessions, dtype="datetime64[D]")) - 1
    return daily.reset_index(drop=True), lookup


def completed_weekly_context(frame: pd.DataFrame) -> tuple[pd.DataFrame, np.ndarray]:
    weeks = frame["timestamp"].dt.tz_localize(None).dt.to_period("W-FRI")
    weekly = frame.groupby(weeks, sort=True).agg(
        open=("open", "first"), high=("high", "max"), low=("low", "min"), close=("close", "last")
    )
    lookup = np.searchsorted(weekly.index.asi8, weeks.array.asi8) - 1
    return weekly.reset_index(drop=True), lookup


def expand_completed(values: pd.Series, lookup: np.ndarray, index: pd.Index) -> pd.Series:
    output = np.full(len(lookup), np.nan)
    valid = lookup >= 0
    output[valid] = values.to_numpy()[lookup[valid]]
    return pd.Series(output, index=index)


def oscillation_state(delta: pd.Series, atr: pd.Series) -> pd.DataFrame:
    velocity = delta.diff() / atr
    sign = np.sign(delta).replace(0, np.nan).ffill()
    crossings = ((sign * sign.shift(1)) < 0).astype(float)
    rate = crossings.rolling(20).mean()
    row = pd.Series(np.arange(len(delta), dtype=float), index=delta.index)
    last_cross = row.where(crossings > 0).ffill()
    age = delta.notna().cumsum().astype(float) - 1
    since = (row - last_cross).where(last_cross.notna(), age).clip(0, 64) / 64
    # For an approximately sinusoidal residual, two crossings form a cycle.
    # This is a causal phase proxy, not a known cycle or future turning point.
    omega = (np.pi * rate).clip(lower=1 / 64)
    quadrature = -delta.diff() / omega
    raw_radius = np.sqrt(delta**2 + quadrature**2)
    radius = raw_radius.clip(lower=atr * 0.05)
    known = (crossings.rolling(20).sum() >= 2) & (raw_radius > atr * 0.05)
    amplitude = delta.rolling(20).std().clip(lower=atr * 0.1)
    return pd.DataFrame(
        {
            "velocity": velocity,
            "acceleration": velocity.diff(),
            "crossing_rate": rate,
            "since_crossing": since,
            "position_z": delta / amplitude,
            "phase_sin": (quadrature / radius).where(known, 0),
            "phase_cos": (delta / radius).where(known, 0),
            "phase_known": known.astype(float),
        }
    )


def make_trend_features(
    frame: pd.DataFrame,
    frequency: str,
    include_parent_context: bool = True,
    include_burst_context: bool = True,
    burst_config: BurstConfig | None = None,
    include_indicators: bool = False,
    indicator_config: IndicatorConfig | None = None,
) -> tuple[np.ndarray, pd.DataFrame]:
    if frequency not in ("daily", "hourly"):
        raise ValueError("Trend features require daily or hourly data.")
    base, _ = make_features(frame)
    close = frame["close"]
    true_range = pd.concat(
        [
            frame["high"] - frame["low"],
            (frame["high"] - close.shift(1)).abs(),
            (frame["low"] - close.shift(1)).abs(),
        ],
        axis=1,
    ).max(axis=1)
    atr = true_range.rolling(14, min_periods=14).mean().clip(lower=close * 1e-4)
    elapsed = frame["timestamp"].diff().dt.total_seconds() / 3600
    velocity = close.diff() / atr
    features = pd.DataFrame(base, index=frame.index[20:], columns=FEATURE_NAMES).reindex(
        frame.index
    )
    features["price_velocity_atr"] = velocity
    features["price_acceleration_atr"] = velocity.diff()
    features["price_velocity_atr_per_clock_hour"] = velocity / elapsed
    features["speed_burst_ratio"] = close.diff().abs().rolling(
        3
    ).mean() / close.diff().abs().rolling(20).mean().clip(lower=close * 1e-6)
    aligned = frame.copy()
    aligned["atr"] = atr
    if frequency == "hourly":
        daily, lookup = completed_daily_context(frame)
    else:
        daily, lookup = frame, np.arange(len(frame))
    for scale in SCALES:
        higher = scale in DAILY_SPANS
        source = daily if higher else frame
        span = DAILY_SPANS.get(
            scale, 3 if scale == "local" else (7 if frequency == "hourly" else 2)
        )
        ma_source = source["close"].ewm(span=span, min_periods=span, adjust=False).mean()
        structure_source = confirmed_structure(source, PIVOT_RADII[scale])
        if higher and frequency == "hourly":
            ma = expand_completed(ma_source, lookup, frame.index)
            slope = expand_completed(ma_source.diff(), lookup, frame.index) / atr
            structure = pd.DataFrame(
                {
                    column: expand_completed(structure_source[column], lookup, frame.index)
                    for column in structure_source
                }
            )
        else:
            ma = ma_source
            slope = ma.diff() / atr
            structure = structure_source
        delta = close - ma
        oscillation = oscillation_state(delta, atr)
        prefix = f"{scale}_"
        features[prefix + "deviation_atr"] = delta / atr
        features[prefix + "ma_slope_atr"] = slope
        features[prefix + "residual_velocity_atr"] = oscillation["velocity"]
        features[prefix + "residual_acceleration_atr"] = oscillation["acceleration"]
        features[prefix + "crossing_rate_20"] = oscillation["crossing_rate"]
        features[prefix + "bars_since_crossing"] = oscillation["since_crossing"]
        for column in ("hh", "hl", "lh", "ll", "structure_known", "structure_direction"):
            features[prefix + column] = structure[column]
        features[prefix + "support_distance_atr"] = ((close - structure["support"]) / atr).where(
            structure["support"].notna(), 0
        )
        features[prefix + "resistance_distance_atr"] = (
            (structure["resistance"] - close) / atr
        ).where(structure["resistance"].notna(), 0)
        direction = structure["structure_direction"]
        features[prefix + "structure_break"] = (
            ((direction > 0) & (close < structure["support"]))
            | ((direction < 0) & (close > structure["resistance"]))
        ).astype(float)
        if scale == "month":
            features["month_ma_trend_direction"] = np.sign(slope)
            features["month_ma_speed_atr"] = slope.abs()
            acceleration_source = ma_source.diff().diff()
            features["month_ma_acceleration_atr"] = (
                expand_completed(acceleration_source, lookup, frame.index) / atr
                if frequency == "hourly"
                else acceleration_source / atr
            )
            for column in ("phase_sin", "phase_cos", "phase_known"):
                features["month_" + column] = oscillation[column]
        aligned[prefix + "ma"] = ma
        aligned[prefix + "ma_slope"] = slope
        aligned[prefix + "direction"] = direction
        aligned[prefix + "support"] = structure["support"]
        aligned[prefix + "resistance"] = structure["resistance"]
    if include_parent_context:
        if frequency == "hourly":
            parent, parent_lookup = daily, lookup
        else:
            parent, parent_lookup = completed_weekly_context(frame)
        parent_ma_source = parent["close"].ewm(span=2, min_periods=2, adjust=False).mean()
        parent_ma = expand_completed(parent_ma_source, parent_lookup, frame.index)
        parent_velocity = (
            expand_completed(parent_ma_source.diff(), parent_lookup, frame.index) / atr
        )
        parent_acceleration = (
            expand_completed(parent_ma_source.diff().diff(), parent_lookup, frame.index) / atr
        )
        features["parent_trend_direction"] = np.sign(parent_velocity)
        features["parent_trend_speed_atr"] = parent_velocity.abs()
        features["parent_trend_acceleration_atr"] = parent_acceleration
        features["parent_ma_deviation_atr"] = (close - parent_ma) / atr
        parent_oscillation = oscillation_state(close - parent_ma, atr)
        for name, column in (
            ("parent_residual_velocity_atr", "velocity"),
            ("parent_residual_acceleration_atr", "acceleration"),
            ("parent_oscillation_position_z", "position_z"),
            ("parent_crossing_rate_20", "crossing_rate"),
            ("parent_phase_sin", "phase_sin"),
            ("parent_phase_cos", "phase_cos"),
            ("parent_phase_known", "phase_known"),
        ):
            features[name] = parent_oscillation[column]
        aligned["parent_ma"] = parent_ma
    if include_parent_context and include_burst_context:
        burst = make_burst_features(frame, atr, burst_config or BurstConfig())
        features = pd.concat([features, burst], axis=1)
        names = TREND_FEATURE_NAMES
    else:
        names = PARENT_TREND_FEATURE_NAMES if include_parent_context else LEGACY_TREND_FEATURE_NAMES
    if include_indicators:
        if not include_parent_context or not include_burst_context:
            raise ValueError("Indicator schema requires parent and burst context.")
        indicators = make_indicator_features(frame, atr, indicator_config or IndicatorConfig())
        features = pd.concat([features, indicators], axis=1)
        names = QUANTIZED_TREND_FEATURE_NAMES
    features = features[names]
    values = features.to_numpy(dtype=np.float32)
    valid = np.isfinite(values).all(axis=1)
    indices = np.flatnonzero(valid)
    if not len(indices):
        raise ValueError(
            "Not enough history for yearly trend features. Supply over 252 daily sessions "
            "plus feature/sequence warmup; hourly data needs completed daily sessions."
        )
    first = int(indices[0])
    if not valid[first:].all():
        raise ValueError("Nonfinite trend features after warmup; no interior rows are dropped.")
    return values[first:], aligned.iloc[first:].reset_index(drop=True)


@dataclass(frozen=True)
class TargetConfig:
    reference_scale: str = "month"
    move_atr: float = 1.0
    break_buffer_atr: float = 0.5

    def validate(self) -> None:
        if self.reference_scale not in SCALES:
            raise ValueError(f"Reference scale must be one of {SCALES}.")
        if not np.isfinite(self.move_atr) or self.move_atr <= 0:
            raise ValueError("Move threshold must be finite and positive.")
        if not np.isfinite(self.break_buffer_atr) or self.break_buffer_atr < 0:
            raise ValueError("Break buffer must be finite and nonnegative.")


def trend_state(frame: pd.DataFrame, config: TargetConfig) -> tuple[np.ndarray, np.ndarray]:
    config.validate()
    prefix = config.reference_scale + "_"
    structural = frame[prefix + "direction"].to_numpy()
    slope = frame[prefix + "ma_slope"].to_numpy()
    direction = np.where(
        structural != 0, structural, np.where(np.abs(slope) >= 0.05, np.sign(slope), 0)
    )
    ma = frame[prefix + "ma"].to_numpy()
    atr = frame["atr"].to_numpy()
    support = frame[prefix + "support"].to_numpy()
    resistance = frame[prefix + "resistance"].to_numpy()
    up_level = (
        np.maximum(ma, np.where(np.isfinite(support), support, ma)) - config.break_buffer_atr * atr
    )
    down_level = (
        np.minimum(ma, np.where(np.isfinite(resistance), resistance, ma))
        + config.break_buffer_atr * atr
    )
    level = np.where(direction > 0, up_level, down_level)
    close = frame["close"].to_numpy()
    active = ((direction > 0) & (close > level)) | ((direction < 0) & (close < level))
    return np.where(active, direction, 0), level


def make_trend_targets(
    frame: pd.DataFrame, horizons: list[int], config: TargetConfig
) -> np.ndarray:
    config.validate()
    if not horizons or min(horizons) < 1 or len(set(horizons)) != len(horizons):
        raise ValueError("Horizons must be unique positive integers.")
    # Per horizon: future MA residual, move class, move-valid mask,
    # future trend-break indicator, break-valid mask.
    output = np.zeros((len(frame), len(horizons), 5), dtype=np.float32)
    close, high, low, opened = (
        frame[column].to_numpy() for column in ("close", "high", "low", "open")
    )
    atr = frame["atr"].to_numpy()
    ma = frame[config.reference_scale + "_ma"].to_numpy()
    direction, break_level = trend_state(frame, config)
    columns = {horizon: column for column, horizon in enumerate(horizons)}
    for origin in range(len(frame) - max(horizons)):
        upper = close[origin] + config.move_atr * atr[origin]
        lower = close[origin] - config.move_atr * atr[origin]
        move, move_valid, resolved, broken = 1, True, False, False
        for step in range(1, max(horizons) + 1):
            future = origin + step
            if not resolved:
                if opened[future] >= upper:
                    move, resolved = 2, True
                elif opened[future] <= lower:
                    move, resolved = 0, True
                else:
                    up, down = high[future] >= upper, low[future] <= lower
                    if up and down:
                        move_valid, resolved = False, True
                    elif up or down:
                        move, resolved = (2 if up else 0), True
            broken = broken or (
                (direction[origin] > 0 and close[future] < break_level[origin])
                or (direction[origin] < 0 and close[future] > break_level[origin])
            )
            if step in columns:
                column = columns[step]
                output[origin, column] = [
                    (close[future] - ma[future]) / atr[origin],
                    move,
                    float(move_valid),
                    float(broken),
                    float(direction[origin] != 0),
                ]
    return output
