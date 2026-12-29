"""Stop-run / shakeout test: intraday spike against a level that closes back, then forward returns."""

import warnings

import numpy as np
import pandas as pd

from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
HORIZONS = (1, 5, 20)
COST = 0.0010


def tstat(x):
    x = x.dropna()
    return x.mean() / (x.std() / np.sqrt(len(x))) if len(x) > 2 and x.std() > 0 else np.nan


def main():
    data, _ = load()
    c, o, h, lo = data["Close"], data["Open"], data["High"], data["Low"]
    prev = c.shift(1)
    sig = c.pct_change().rolling(20).std().shift(1)
    down_spike = (lo / prev - 1) / sig
    up_spike = (h / prev - 1) / sig
    loc = (c - lo) / (h - lo)
    events = {
        "flush_down (low<=-2s, close in upper 60%)": (down_spike <= -2) & (loc >= 0.6),
        "flush_down strong (low<=-3s, close upper 60%)": (down_spike <= -3) & (loc >= 0.6),
        "flush_up (high>=2s, close in lower 40%)": (up_spike >= 2) & (loc <= 0.4),
        "flush_up strong (high>=3s, close lower 40%)": (up_spike >= 3) & (loc <= 0.4),
        "plain_drop (close<=-2s, close in lower 40%)": ((c / prev - 1) / sig <= -2) & (loc <= 0.4),
        "plain_rise (close>=2s, close in upper 60%)": ((c / prev - 1) / sig >= 2) & (loc >= 0.6),
    }
    split = "2022-01-01"
    for hh in HORIZONS:
        f = c.shift(-hh) / o.shift(-1) - 1
        f = f.sub(f.mean(axis=1), axis=0)
        print(f"\n== horizon {hh}d: abnormal fwd return, bps, per-date averages ==")
        for name, ev in events.items():
            daily = f.where(ev).mean(axis=1)
            n = int(ev.sum().sum())
            first, second = daily[:split], daily[split:]
            print(
                f"{name:48s} n={n:6d} all={daily.mean() * 1e4:7.1f} (t={tstat(daily):5.2f}) "
                f"pre22={first.mean() * 1e4:7.1f} post22={second.mean() * 1e4:7.1f} "
                f"net_if_long={daily.mean() * 1e4 - COST * 1e4:7.1f}"
            )
    print("\nPositive = stock outperforms afterwards (reversal for down events, continuation for up).")
    return pd.Series(dtype=float)


if __name__ == "__main__":
    main()
