import numpy as np
import pandas as pd

CANDLE_NAMES = (
    "step_state",
    "body_direction",
    "spread_bucket",
    "close_zone_bucket",
    "upper_wick_bucket",
    "lower_wick_bucket",
)
RECENT_NAMES = [f"recent_{lag}_{field}" for lag in range(1, 5) for field in CANDLE_NAMES[:3]]
STEP_ATR = 0.5
LADDER_SPEC = {
    "rung_size_prior_atr": STEP_ATR,
    "atr_period": 14,
    "rounding": "nearest rung; half-rung ties away from zero",
    "signed_rungs": [-3, -2, -1, 0, 1, 2, 3],
    "outer_rungs": "clipped: -3 and +3 include larger moves",
    "reference": "previous observed bar close",
}


def causal_atr(frame):
    close, high, low = (frame[name] for name in ("close", "high", "low"))
    previous = close.shift(1)
    true_range = pd.concat(
        [high - low, (high - previous).abs(), (low - previous).abs()], axis=1
    ).max(axis=1)
    return true_range.rolling(14).mean().clip(lower=close * 1e-4)


def prior_atr(frame):
    return causal_atr(frame).shift(1)


def symbolic_bars(frame):
    close, opened, high, low = (frame[name] for name in ("close", "open", "high", "low"))
    previous = close.shift(1)
    atr = prior_atr(frame)
    movement = (close - previous) / atr
    magnitude = movement.abs()
    size = np.floor(magnitude.fillna(0) / STEP_ATR + 0.5).clip(upper=3)
    step = np.sign(movement).fillna(0) * size + 3
    body = (close - opened) / atr
    direction = np.sign(body).where(body.abs() > 0.05, 0)
    spread = high - low
    normalized_spread = spread / atr
    position = ((close - low) / spread).where(spread > 0, 0.5)
    upper = ((high - pd.concat([close, opened], axis=1).max(axis=1)) / spread).where(spread > 0, 0)
    lower = ((pd.concat([close, opened], axis=1).min(axis=1) - low) / spread).where(spread > 0, 0)
    values = np.column_stack(
        [
            step,
            direction,
            np.digitize(normalized_spread.fillna(0), [0.75, 1.5]),
            np.digitize(position, [1 / 3, 2 / 3]),
            np.digitize(upper, [0.1, 0.4]),
            np.digitize(lower, [0.1, 0.4]),
        ]
    ).astype(np.float32)
    known = atr.notna().to_numpy()
    values[~known] = 0
    return values, known
