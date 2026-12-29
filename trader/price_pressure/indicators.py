from dataclasses import dataclass

import numpy as np
import pandas as pd

INDICATOR_FEATURE_NAMES = (
    "rsi",
    "rsi_change",
    "rsi_regime",
    "macd_atr",
    "macd_signal_atr",
    "macd_histogram_atr",
    "macd_histogram_velocity_atr",
    "macd_cross_direction",
)


@dataclass(frozen=True)
class IndicatorConfig:
    rsi_period: int = 14
    macd_fast: int = 12
    macd_slow: int = 26
    macd_signal: int = 9

    def validate(self) -> None:
        for value in (self.rsi_period, self.macd_fast, self.macd_slow, self.macd_signal):
            if not isinstance(value, int) or isinstance(value, bool) or value < 2:
                raise ValueError("Indicator periods must be integers of at least two bars.")
        if self.macd_fast >= self.macd_slow:
            raise ValueError("MACD fast period must be smaller than its slow period.")


def wilder_average(values: pd.Series, period: int) -> pd.Series:
    output = np.full(len(values), np.nan)
    source = values.to_numpy()
    if len(values) > period:
        output[period] = source[1 : period + 1].mean()
        for i in range(period + 1, len(values)):
            output[i] = ((period - 1) * output[i - 1] + source[i]) / period
    return pd.Series(output, index=values.index)


def make_indicator_features(
    frame: pd.DataFrame, atr: pd.Series, config: IndicatorConfig
) -> pd.DataFrame:
    config.validate()
    close = frame["close"]
    delta = close.diff()
    gain = wilder_average(delta.clip(lower=0), config.rsi_period)
    loss = wilder_average((-delta).clip(lower=0), config.rsi_period)
    total = gain + loss
    rsi = (gain / total.where(total > 0)).where(total != 0, 0.5)
    fast = close.ewm(span=config.macd_fast, min_periods=config.macd_fast, adjust=False).mean()
    slow = close.ewm(span=config.macd_slow, min_periods=config.macd_slow, adjust=False).mean()
    macd = fast - slow
    signal = macd.ewm(span=config.macd_signal, min_periods=config.macd_signal, adjust=False).mean()
    histogram = macd - signal
    sign = np.sign(histogram).replace(0, np.nan).ffill()
    crossing = (sign * sign.shift(1)) < 0
    return pd.DataFrame(
        {
            "rsi": rsi,
            "rsi_change": rsi.diff(),
            "rsi_regime": np.where(rsi >= 0.7, 1, np.where(rsi <= 0.3, -1, 0)),
            "macd_atr": macd / atr,
            "macd_signal_atr": signal / atr,
            "macd_histogram_atr": histogram / atr,
            "macd_histogram_velocity_atr": histogram.diff() / atr,
            "macd_cross_direction": sign.where(crossing, 0),
        }
    )
