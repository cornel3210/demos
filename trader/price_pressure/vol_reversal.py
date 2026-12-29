"""Do daily trends reverse soon after a high-volatility onset?

Onset: the day's range is at least `ratio` times its trailing 20-day mean, after a calm period
(mean range ratio of the previous 5 days below 1.0). Prior trend: sign of the previous
`lookback`-day return, measured through the day before the onset. Forward return: from the
onset day's close, scaled by trailing daily sigma and signed against the prior trend, so a
positive value is a reversal. Each onset is compared with all other days with the same
prior-trend sign.
"""

import sys
from pathlib import Path

import numpy as np
import pandas as pd

from price_pressure.data import read_prices

HORIZONS = (1, 3, 5, 10)


def stock_frame(path, lookback):
    raw = read_prices(path, "daily")
    close = raw.close.reset_index(drop=True)
    log_close = np.log(close)
    ret = log_close.diff()
    sigma = ret.rolling(60).std().shift(1)
    day_range = ((raw.high - raw.low) / raw.open).reset_index(drop=True)
    ratio = day_range / day_range.shift(1).rolling(20).mean()
    calm = ratio.shift(1).rolling(5).mean() < 1.0
    trend = np.sign(log_close.shift(1) - log_close.shift(1 + lookback))
    frame = pd.DataFrame(
        {
            "date": pd.to_datetime(raw.timestamp, utc=True).dt.tz_localize(None).dt.normalize(),
            "stock": Path(path).stem,
            "ratio": ratio,
            "calm": calm,
            "trend": trend,
            "same_dir": np.sign(ret) == trend,
        }
    )
    for horizon in HORIZONS:
        forward = (log_close.shift(-horizon) - log_close) / (sigma * np.sqrt(horizon))
        frame[f"rev{horizon}"] = -trend * forward
    return frame.dropna(subset=["ratio", "trend", "calm", "rev10", "same_dir"])


def block_mean(frame, column, rng):
    daily = frame.groupby("date")[column].mean()
    values, size = daily.to_numpy(), len(daily)
    draws = [
        values[
            (rng.integers(0, size - 9, size=(size + 9) // 10)[:, None] + np.arange(10)).ravel()[
                :size
            ]
        ].mean()
        for _ in range(300)
    ]
    return float(daily.mean()), *np.quantile(draws, [0.025, 0.975])


def main(data_dir, lookback):
    frames = [stock_frame(p, lookback) for p in sorted(Path(data_dir).glob("*.csv"))]
    table = pd.concat(frames, ignore_index=True)
    table = table[table.trend != 0]
    rng = np.random.default_rng(3)
    print(f"{table.stock.nunique()} stocks, prior trend = {lookback}-day return")
    print("positive = reversal against the prior trend, in daily sigmas; baseline = every day")
    base = {h: block_mean(table, f"rev{h}", rng) for h in HORIZONS}
    groups = {
        "all days (baseline)": table.index == table.index,
        "onset ratio>=1.5": table.calm & (table.ratio >= 1.5),
        "onset ratio>=2.0": table.calm & (table.ratio >= 2.0),
        "onset ratio>=2.0, spike WITH trend": table.calm & (table.ratio >= 2.0) & table.same_dir,
        "onset ratio>=2.0, spike AGAINST trend": table.calm
        & (table.ratio >= 2.0)
        & ~table.same_dir,
    }
    for name, mask in groups.items():
        sub = table[mask]
        line = [f"{name:38s} n={len(sub):6d}"]
        for h in HORIZONS:
            mean, low, high = block_mean(sub, f"rev{h}", rng)
            shift = 0.0 if "baseline" in name else base[h][0]
            line.append(f"{h}d {mean - shift:+.3f}[{low - shift:+.2f},{high - shift:+.2f}]")
        print("  ".join(line))
    sub = table[table.calm & (table.ratio >= 2.0)]
    print(
        f"\nshare of onsets where the next 5 days reverse the prior trend: "
        f"{100 * (sub.rev5 > 0).mean():.1f}% vs {100 * (table.rev5 > 0).mean():.1f}% for all days"
    )


if __name__ == "__main__":
    main(sys.argv[1], int(sys.argv[2]))
