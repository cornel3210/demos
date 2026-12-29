from dataclasses import dataclass

import numpy as np
import pandas as pd

from .burst import BURST_FEATURE_NAMES, BurstConfig
from .data import FEATURE_NAMES
from .event_sessions import default_schedule
from .indicators import INDICATOR_FEATURE_NAMES
from .trend import QUANTIZED_TREND_FEATURE_NAMES, SPEED_FEATURES

EVENT_NAMES = ("unresolved", "continuation", "reversal")
EVENT_BASE_NAMES = [
    *FEATURE_NAMES,
    *SPEED_FEATURES,
    *(
        f"{scale}_{field}"
        for scale in ("local", "day", "week", "month")
        for field in (
            "deviation_atr",
            "ma_slope_atr",
            "residual_velocity_atr",
            "residual_acceleration_atr",
            "structure_direction",
            "structure_known",
        )
    ),
    "parent_trend_direction",
    "parent_trend_speed_atr",
    "parent_trend_acceleration_atr",
    "parent_ma_deviation_atr",
    "parent_residual_velocity_atr",
    "parent_residual_acceleration_atr",
    "parent_oscillation_position_z",
    "parent_crossing_rate_20",
    "month_ma_trend_direction",
    "month_ma_speed_atr",
    "month_ma_acceleration_atr",
    *BURST_FEATURE_NAMES,
    *INDICATOR_FEATURE_NAMES,
]
EVENT_FEATURE_NAMES = [
    *EVENT_BASE_NAMES,
    "history_short_return",
    "history_medium_return",
    "history_full_return",
    "history_short_volatility",
    "history_medium_volatility",
    "history_full_volatility",
    "history_high_distance_atr",
    "history_low_distance_atr",
    "history_position_fraction",
    "continuation_distance_atr",
    "reversal_distance_atr",
]
RECORD_COLUMNS = [
    "origin",
    "timestamp",
    "direction",
    "close",
    "origin_atr",
    "burst_origin",
    "observed_extreme",
    "continuation_level",
    "reversal_level",
]


@dataclass(frozen=True)
class EventConfig:
    lookback: int = 149
    pullback_fraction: float = 0.25
    min_pullback_atr: float = 0.25
    max_pullback_fraction: float = 0.75
    barrier_buffer_atr: float = 0.25

    def validate(self):
        if (
            not isinstance(self.lookback, int)
            or isinstance(self.lookback, bool)
            or self.lookback < 21
        ):
            raise ValueError("Event lookback must be an integer of at least 21 bars.")
        numbers = (
            self.pullback_fraction,
            self.min_pullback_atr,
            self.max_pullback_fraction,
            self.barrier_buffer_atr,
        )
        if not all(np.isfinite(x) for x in numbers) or not (
            0 < self.pullback_fraction < self.max_pullback_fraction < 1
            and self.min_pullback_atr > 0
            and self.barrier_buffer_atr > 0
        ):
            raise ValueError("Invalid event pullback thresholds or barrier buffer.")


def extract_events(
    features: np.ndarray,
    frame: pd.DataFrame,
    config: EventConfig,
    burst: BurstConfig,
) -> tuple[np.ndarray, pd.DataFrame]:
    config.validate()
    burst.validate()
    if features.shape != (len(frame), len(QUANTIZED_TREND_FEATURE_NAMES)):
        raise ValueError("Event features require the complete price-only indicator schema.")
    indices = {name: i for i, name in enumerate(QUANTIZED_TREND_FEATURE_NAMES)}
    base_indices = [indices[name] for name in EVENT_BASE_NAMES]
    closes, atr = frame["close"].to_numpy(), frame["atr"].to_numpy()
    vectors, records = [], []
    episode, issued = None, False
    for i, values in enumerate(features):
        if not values[indices["burst_context_known"]]:
            episode, issued = None, False
            continue
        start = i - round(float(values[indices["burst_age_fraction"]]) * burst.burst_window)
        if start != episode:
            episode, issued = start, False
        retracement = float(values[indices["pullback_retracement_ratio"]])
        pullback = float(values[indices["pullback_size_atr"]])
        if issued or retracement < config.pullback_fraction or pullback < config.min_pullback_atr:
            continue
        # Consume the first threshold crossing, even if it is too deep or lacks history.
        issued = True
        if start < 0 or i < config.lookback - 1 or retracement > config.max_pullback_fraction:
            continue
        direction = int(values[indices["burst_direction"]])
        if direction not in (-1, 1):
            raise ValueError("An active event requires a signed burst direction.")
        frozen_atr = float(atr[start])
        extreme = float(closes[i] + direction * pullback * frozen_atr)
        origin_price = float(closes[start])
        continuation = extreme + direction * config.barrier_buffer_atr * frozen_atr
        reversal = origin_price - direction * config.barrier_buffer_atr * frozen_atr
        continuation_distance = direction * (continuation - closes[i]) / frozen_atr
        reversal_distance = direction * (closes[i] - reversal) / frozen_atr
        if frozen_atr <= 0 or min(continuation_distance, reversal_distance) <= 0:
            raise ValueError("Event barriers must bracket the forecast close.")
        history = closes[i - config.lookback + 1 : i + 1]
        returns = np.diff(np.log(history))
        periods = (5, 20, config.lookback - 1)
        low, high = float(history.min()), float(history.max())
        summary = [
            *(float(returns[-period:].sum()) for period in periods),
            *(float(returns[-period:].std()) for period in periods),
            (high - closes[i]) / frozen_atr,
            (closes[i] - low) / frozen_atr,
            (closes[i] - low) / (high - low) if high > low else 0.5,
            continuation_distance,
            reversal_distance,
        ]
        vectors.append(np.r_[values[base_indices], summary])
        records.append(
            [
                i,
                frame["timestamp"].iloc[i],
                direction,
                float(closes[i]),
                frozen_atr,
                origin_price,
                extreme,
                continuation,
                reversal,
            ]
        )
    matrix = np.asarray(vectors, dtype=np.float32).reshape(-1, len(EVENT_FEATURE_NAMES))
    if not np.isfinite(matrix).all():
        raise ValueError("Nonfinite event features.")
    return matrix, pd.DataFrame(records, columns=RECORD_COLUMNS)


def event_targets(frame: pd.DataFrame, records: pd.DataFrame, horizon: int):
    if not isinstance(horizon, int) or horizon < 1:
        raise ValueError("Event horizon must be a positive integer.")
    outcomes = np.zeros(len(records), dtype=np.int64)
    durations = np.full(len(records), horizon, dtype=np.int64)
    closes = frame["close"].to_numpy()
    for j, event in enumerate(records.itertuples(index=False)):
        if event.origin + horizon >= len(frame):
            raise ValueError("Event target needs a complete observed future horizon.")
        future = closes[event.origin + 1 : event.origin + horizon + 1]
        continuation = event.direction * (future - event.continuation_level) >= 0
        reversal = event.direction * (future - event.reversal_level) <= 0
        hits = np.flatnonzero(continuation | reversal)
        if len(hits):
            first = int(hits[0])
            outcomes[j] = 1 if continuation[first] else 2
            durations[j] = first + 1
    return outcomes, durations


def risk_rows(
    states: np.ndarray,
    outcomes: np.ndarray,
    durations: np.ndarray,
    horizon: int,
    schedule: np.ndarray | None = None,
):
    if (
        states.ndim != 2
        or len(states) != len(outcomes)
        or durations.shape != outcomes.shape
        or not np.isin(outcomes, (0, 1, 2)).all()
        or (durations < 1).any()
        or (durations > horizon).any()
        or ((outcomes == 0) & (durations != horizon)).any()
    ):
        raise ValueError("Invalid competing-risk event targets.")
    event_ids = np.repeat(np.arange(len(states)), durations)
    steps = np.concatenate([np.arange(1, int(duration) + 1) for duration in durations])
    labels = np.zeros(len(steps), dtype=np.int64)
    ends = np.cumsum(durations) - 1
    labels[ends] = outcomes
    schedule = default_schedule(len(states), horizon) if schedule is None else schedule
    if schedule.shape != (len(states), horizon, 8):
        raise ValueError("Invalid event session-feature alignment.")
    return (
        np.column_stack([states[event_ids], schedule[event_ids, steps - 1]]).astype(np.int64),
        labels,
        event_ids,
    )


def hazard_distribution(hazards: np.ndarray):
    if (
        hazards.ndim != 3
        or hazards.shape[-1] != 3
        or not np.isfinite(hazards).all()
        or (hazards < 0).any()
        or not np.allclose(hazards.sum(axis=-1), 1, atol=1e-6)
    ):
        raise ValueError("Competing hazards must be finite three-class probability distributions.")
    survival_before = np.concatenate(
        [np.ones((len(hazards), 1)), np.cumprod(hazards[:, :-1, 0], axis=1)], axis=1
    )
    incidence = survival_before[..., None] * hazards[..., 1:]
    cumulative = np.cumsum(incidence, axis=1)
    survival = np.cumprod(hazards[..., 0], axis=1)
    probabilities = np.concatenate([survival[..., None], cumulative], axis=-1)
    return probabilities, incidence, survival_before


def survival_nll(hazards: np.ndarray, outcomes: np.ndarray, durations: np.ndarray) -> float:
    hazard_distribution(hazards)
    terms = np.arange(hazards.shape[1])[None, :] < durations[:, None]
    labels = np.zeros(terms.shape, dtype=int)
    labels[np.arange(len(outcomes)), durations - 1] = outcomes
    likelihood = hazards[
        np.arange(len(hazards))[:, None], np.arange(hazards.shape[1])[None, :], labels
    ]
    return float((-np.log(likelihood.clip(1e-12, 1)) * terms).sum() / len(outcomes))
