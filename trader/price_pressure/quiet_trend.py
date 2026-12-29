"""After a quiet, stagnant stretch that follows a clear trend, does the trend continue?

For each bar t (known through bar t-1):
  quiet     = mean range of the last `quiet` bars is below `ratio` times the mean range of the
              `base` bars before them, and net movement over the quiet window is small;
  trend     = sign of the move over the `trend` bars before the quiet window, counted only
              when it exceeds `strength` sigma;
  forward   = return from bar t-1's close, signed by the trend (positive = continuation).
Quiet cases are compared with non-quiet cases that have an equally clear prior trend.
"""

import sys
from pathlib import Path

import numpy as np
import pandas as pd

from price_pressure.data import read_prices

SETTINGS = {
    "daily": {"quiet": 5, "trend": 10, "base": 60, "horizons": (1, 3, 5, 10)},
    "hourly": {"quiet": 6, "trend": 14, "base": 140, "horizons": (1, 3, 6)},
}


def stock_frame(path, frequency, ratio, strength):
    cfg = SETTINGS[frequency]
    quiet, trend, base = cfg["quiet"], cfg["trend"], cfg["base"]
    raw = read_prices(path, frequency)
    local = pd.to_datetime(raw.timestamp, utc=True)
    if frequency == "hourly":
        local = local.dt.tz_convert("America/New_York")
    day = local.dt.tz_localize(None).dt.normalize().reset_index(drop=True)
    log_close = np.log(raw.close).reset_index(drop=True)
    span = ((raw.high - raw.low) / raw.open).reset_index(drop=True)
    sigma = log_close.diff().rolling(base).std()
    # Everything below describes bars up to t-1 only.
    recent_range = span.rolling(quiet).mean().shift(1)
    normal_range = span.rolling(base).mean().shift(1 + quiet)
    squeeze = recent_range / normal_range
    sigma_known = sigma.shift(1 + quiet)
    stagnant = (log_close.shift(1) - log_close.shift(1 + quiet)).abs() < (
        0.75 * sigma_known * np.sqrt(quiet)
    )
    earlier = log_close.shift(1 + quiet) - log_close.shift(1 + quiet + trend)
    scaled = earlier / (sigma_known * np.sqrt(trend))
    clear = scaled.abs() >= strength
    side = np.sign(earlier)
    frame = pd.DataFrame(
        {
            "date": day,
            "stock": Path(path).stem,
            "quiet": (squeeze < ratio) & stagnant,
            "clear": clear,
            "side": side,
        }
    )
    for horizon in cfg["horizons"]:
        forward = (log_close.shift(-horizon) - log_close.shift(1)) / (
            sigma_known * np.sqrt(horizon + 1)
        )
        if frequency == "hourly":
            forward = forward.where(day.shift(-horizon) == day)
        frame[f"cont{horizon}"] = side * forward
        frame[f"up{horizon}"] = (forward > 0).where(forward.notna())
    return frame.dropna(subset=[f"up{cfg['horizons'][-1]}"])


def block_mean(frame, column, rng, block):
    daily = frame.groupby("date")[column].mean()
    values, size = daily.to_numpy(), len(daily)
    if size <= block + 1:
        return float(daily.mean()), np.nan, np.nan
    draws = []
    for _ in range(300):
        starts = rng.integers(0, size - block + 1, size=(size + block - 1) // block)
        draws.append(values[(starts[:, None] + np.arange(block)).ravel()[:size]].mean())
    return float(daily.mean()), *np.quantile(draws, [0.025, 0.975])


def main(data_dir, frequency, ratio=0.7, strength=1.0):
    horizons = SETTINGS[frequency]["horizons"]
    table = pd.concat(
        [stock_frame(p, frequency, ratio, strength) for p in sorted(Path(data_dir).glob("*.csv"))],
        ignore_index=True,
    )
    everything = table
    table = table[table.clear & table.side.notna()]
    block = 10 if frequency == "daily" else 20
    rng = np.random.default_rng(4)
    print(
        f"{frequency}: {table.stock.nunique()} stocks, quiet = range < {ratio}x normal and "
        f"stagnant; prior trend >= {strength} sigma"
    )
    print("continuation% = share of cases continuing the prior trend; sigma = mean signed move")
    print(
        "unconditional up-move rate, all bars: "
        + "  ".join(f"{h}: {100 * everything[f'up{h}'].mean():.1f}%" for h in horizons)
    )
    for name, mask in (
        ("non-quiet (baseline)", ~table.quiet),
        ("quiet & stagnant", table.quiet),
        ("quiet, prior UP trend", table.quiet & (table.side > 0)),
        ("quiet, prior DOWN trend", table.quiet & (table.side < 0)),
    ):
        sub = table[mask]
        parts = [f"{name:26s} n={len(sub):6d}"]
        for horizon in horizons:
            column = f"cont{horizon}"
            valid = sub[column].dropna()
            mean, low, high = block_mean(sub.dropna(subset=[column]), column, rng, block)
            parts.append(
                f"{horizon}: {100 * (valid > 0).mean():4.1f}% {mean:+.3f}[{low:+.2f},{high:+.2f}]"
            )
        print("  ".join(parts))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], *(float(x) for x in sys.argv[3:]))
