from dataclasses import dataclass

import numpy as np
import pandas as pd

BURST_FEATURE_NAMES = (
    "burst_detection_velocity_atr",
    "burst_speed_ratio",
    "burst_detected_direction",
    "burst_context_known",
    "burst_direction",
    "burst_age_fraction",
    "burst_leg_size_atr",
    "burst_leg_duration_fraction",
    "burst_leg_speed_atr",
    "pullback_size_atr",
    "pullback_max_depth_atr",
    "pullback_duration_fraction",
    "pullback_retracement_ratio",
    "pullback_duration_ratio",
    "pullback_speed_atr",
    "pullback_speed_ratio",
    "pullback_recovery_fraction",
    "burst_followthrough_atr",
    "burst_progress_velocity_atr",
    "burst_progress_acceleration_atr",
)


@dataclass(frozen=True)
class BurstConfig:
    speed_window: int = 20
    burst_window: int = 20
    burst_atr: float = 1.0
    burst_speed_ratio: float = 2.0

    def validate(self) -> None:
        for value in (self.speed_window, self.burst_window):
            if not isinstance(value, int) or isinstance(value, bool) or value < 2:
                raise ValueError("Speed and burst windows must be integers of at least two bars.")
        for value in (self.burst_atr, self.burst_speed_ratio):
            if not np.isfinite(value) or value <= 0:
                raise ValueError("Burst thresholds must be finite and positive.")


def make_burst_features(frame: pd.DataFrame, atr: pd.Series, config: BurstConfig) -> pd.DataFrame:
    config.validate()
    close = frame["close"]
    delta = close.diff()
    speed = delta / atr.shift(1)
    usual_speed = delta.abs().shift(1).rolling(config.speed_window).mean()
    ratio = delta.abs() / usual_speed.clip(lower=close.shift(1) * 1e-6)
    detected = (speed.abs() >= config.burst_atr) & (ratio >= config.burst_speed_ratio)
    features = pd.DataFrame(0.0, index=frame.index, columns=BURST_FEATURE_NAMES)
    features["burst_detection_velocity_atr"] = speed
    features["burst_speed_ratio"] = ratio
    features["burst_detected_direction"] = np.sign(speed).where(detected, 0)
    prices, volatility, changes = close.to_numpy(), atr.to_numpy(), delta.to_numpy()
    origin = None
    columns = {name: index for index, name in enumerate(BURST_FEATURE_NAMES)}
    values = features.to_numpy(copy=True)
    for i in range(1, len(frame)):
        if origin is not None and i - origin > config.burst_window:
            origin = None
        if origin is None and detected.iloc[i]:
            origin, peak_index = i - 1, i
            direction = float(np.sign(changes[i]))
            origin_atr, peak = volatility[i - 1], prices[i]
            deepest = 0.0
        elif origin is not None and direction * (prices[i] - peak) > 0:
            peak, peak_index, deepest = prices[i], i, 0.0
        if origin is None:
            continue
        # Track closing-price extremes as they occur; never backdate a turning point.
        leg_size = direction * (peak - prices[origin])
        leg_duration = peak_index - origin
        pullback_size = max(direction * (peak - prices[i]), 0.0)
        deepest = max(deepest, pullback_size)
        pullback_duration = i - peak_index
        leg_speed = leg_size / leg_duration
        pullback_speed = pullback_size / pullback_duration if pullback_duration > 0 else 0.0
        state = {
            "burst_context_known": 1.0,
            "burst_direction": direction,
            "burst_age_fraction": (i - origin) / config.burst_window,
            "burst_leg_size_atr": leg_size / origin_atr,
            "burst_leg_duration_fraction": leg_duration / config.burst_window,
            "burst_leg_speed_atr": leg_speed / origin_atr,
            "pullback_size_atr": pullback_size / origin_atr,
            "pullback_max_depth_atr": deepest / origin_atr,
            "pullback_duration_fraction": pullback_duration / config.burst_window,
            "pullback_retracement_ratio": pullback_size / leg_size,
            "pullback_duration_ratio": pullback_duration / leg_duration,
            "pullback_speed_atr": pullback_speed / origin_atr,
            "pullback_speed_ratio": pullback_speed / leg_speed,
            "pullback_recovery_fraction": (deepest - pullback_size) / deepest
            if deepest > 0
            else 0.0,
            "burst_followthrough_atr": direction * (prices[i] - prices[origin]) / origin_atr,
            "burst_progress_velocity_atr": direction * changes[i] / origin_atr,
            "burst_progress_acceleration_atr": (
                direction * (changes[i] - changes[i - 1]) / origin_atr
            ),
        }
        for name, value in state.items():
            values[i, columns[name]] = value
        # Expose a complete reversal at this bar before allowing another event.
        if pullback_size >= leg_size:
            origin = None
    return pd.DataFrame(values, index=frame.index, columns=BURST_FEATURE_NAMES)
