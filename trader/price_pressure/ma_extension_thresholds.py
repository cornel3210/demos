"""P(>=10% drawdown within 60 days) by how far price is ABOVE each MA (in %)."""

import warnings

import numpy as np
import pandas as pd

from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
N, DD = 60, -0.10
BINS = [0, 5, 10, 15, 20, 30, 40, 60, 1000]
FIVE = ["NVDA", "GOOGL", "MSFT", "META", "TSLA"]


def fwd_min(c):
    return c[::-1].shift(1).rolling(N, min_periods=N).min()[::-1]


def table(c, label):
    hit = (fwd_min(c) / c - 1) <= DD
    valid = fwd_min(c).notna()
    mid = c.index[len(c) // 2]
    print(f"\n=== {label}  (baza P={hit[valid].stack().mean():.1%}) ===")
    for w in (20, 50, 100, 200):
        ext = (c / c.rolling(w).mean() - 1) * 100
        ok = valid & ext.notna()
        print(f"-- peste MA{w}: bin %, n, P(scadere>=10% in 60z), semnal pe jumatati")
        for lo, hi in zip(BINS[:-1], BINS[1:]):
            m = ok & (ext >= lo) & (ext < hi)
            n = int(m.stack().sum())
            if n < 200:
                continue
            p = hit[m].stack().mean()
            h1 = hit[m & (c.index < mid)[:, None]].stack().mean()
            h2 = hit[m & (c.index >= mid)[:, None]].stack().mean()
            print(f"  {lo:>3}-{hi if hi < 1000 else 'inf':<4} n={n:>7}  P={p:5.1%}  H1={h1:5.1%}  H2={h2:5.1%}")


def main():
    data, _ = load()
    c = data["Close"]
    c = c[c.index >= "2018-01-01"]
    table(c, "S&P500 (467 actiuni)")
    five = [t for t in FIVE if t in c.columns]
    table(c[five], f"AI {five}")


if __name__ == "__main__":
    main()
