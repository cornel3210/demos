import numpy as np
import pandas as pd

from price_pressure.data import read_prices
from price_pressure.hybrid_miner import COLUMNS, build_dataset
from price_pressure.volatility import next_bar, next_bar_features


def synthetic_hourly(path, days=600, seed=4):
    rng = np.random.default_rng(seed)
    stamps = []
    for day in pd.bdate_range("2025-01-02", periods=days, tz="America/New_York"):
        stamps += [day + pd.Timedelta(hours=9, minutes=30 + 60 * hour) for hour in range(7)]
    close = 100 * np.exp(np.cumsum(rng.normal(0, 0.004, len(stamps))))
    open_ = np.r_[close[0], close[:-1]]
    frame = pd.DataFrame(
        {
            "timestamp": pd.DatetimeIndex(stamps).tz_convert("UTC"),
            "open": open_,
            "high": np.maximum(open_, close) * 1.001,
            "low": np.minimum(open_, close) * 0.999,
            "close": close,
        }
    )
    frame.to_csv(path, index=False)
    return frame


def test_next_bar_rolls_over_weekend_and_session():
    friday_last = pd.Timestamp("2025-01-10 20:30", tz="UTC")
    assert next_bar(friday_last) == pd.Timestamp("2025-01-13 14:30", tz="UTC")
    assert next_bar(pd.Timestamp("2025-01-08 15:30", tz="UTC")) == pd.Timestamp(
        "2025-01-08 16:30", tz="UTC"
    )


def test_placeholder_features_match_training_row_and_ignore_target(tmp_path):
    path = tmp_path / "SYN.csv"
    synthetic_hourly(path)
    table = build_dataset([path])
    raw = read_prices(path, "hourly")
    row = table.iloc[len(table) // 2]
    cut = raw.index[raw.timestamp == row.timestamp][0]
    live, stamp = next_bar_features(raw.iloc[:cut].reset_index(drop=True), "SYN")
    assert stamp == row.timestamp
    assert (live[COLUMNS].iloc[0] == row[COLUMNS]).all()
    assert live.session_hour.iloc[0] == row.session_hour
