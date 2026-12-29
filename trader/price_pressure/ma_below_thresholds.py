"""P(>=+10% rise within 60 days) and mean 20d abnormal return by how far price is BELOW each MA (in %)."""

import warnings

import numpy as np
import pandas as pd

from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
N, UP = 60, 0.10
BINS = [0, 5, 10, 15, 20, 30, 40, 60, 1000]
FIVE = ["NVDA", "GOOGL", "MSFT", "META", "TSLA"]


def table(c, label):
    fmax = c[::-1].shift(1).rolling(N, min_periods=N).max()[::-1]
    valid = fmax.notna()
    hit = (fmax / c - 1) >= UP
    r20 = c.shift(-20) / c - 1
    ab20 = r20.sub(r20.mean(axis=1), axis=0)
    mid = c.index[len(c) // 2]
    first = pd.Series(c.index < mid, index=c.index)
    print(f"\n=== {label}  (baza P(+10% in 60z)={hit[valid].stack().mean():.1%}) ===")
    for w in (20, 50, 100, 200):
        below = -(c / c.rolling(w).mean() - 1) * 100
        ok = valid & below.notna()
        print(f"-- sub MA{w}: bin %, n, P(+10% in 60z) [H1/H2], abnormal 20z [H1/H2]")
        for lo, hi in zip(BINS[:-1], BINS[1:]):
            m = ok & (below >= lo) & (below < hi)
            n = int(m.stack().sum())
            if n < 200:
                continue
            m1 = m.mul(first, axis=0).astype(bool)
            m2 = m & ~m1
            print(
                f"  {lo:>3}-{hi if hi < 1000 else 'inf':<4} n={n:>7}  P={hit[m].stack().mean():5.1%}"
                f" [{hit[m1].stack().mean():5.1%}/{hit[m2].stack().mean():5.1%}]"
                f"  ab20={ab20[m].stack().mean() * 1e4:+5.0f}bp"
                f" [{ab20[m1].stack().mean() * 1e4:+4.0f}/{ab20[m2].stack().mean() * 1e4:+4.0f}]"
            )


def combined(c, label):
    """Price below ALL four MAs by at least X% each."""
    fmax = c[::-1].shift(1).rolling(N, min_periods=N).max()[::-1]
    hit = (fmax / c - 1) >= UP
    r20 = c.shift(-20) / c - 1
    ab20 = r20.sub(r20.mean(axis=1), axis=0)
    vol = c.pct_change().rolling(60).std() * np.sqrt(252)
    depth = pd.concat(
        [-(c / c.rolling(w).mean() - 1) * 100 for w in (20, 50, 100, 200)]
    ).groupby(level=0).min() if False else None
    below = {w: -(c / c.rolling(w).mean() - 1) * 100 for w in (20, 50, 100, 200)}
    depth = np.minimum.reduce([below[w].values for w in below])
    depth = pd.DataFrame(depth, index=c.index, columns=c.columns)
    ok = fmax.notna() & depth.notna()
    first = pd.Series(c.index < c.index[len(c) // 2], index=c.index)
    print(f"\n=== COMBINAT: sub TOATE 4 MA cu cel putin X% fiecare | {label} (baza P={hit[ok].stack().mean():.1%}) ===")
    for x in (0, 3, 5, 8, 10, 15, 20, 25, 30):
        m = ok & (depth >= x)
        n = int(m.stack().sum())
        if n < 100:
            continue
        m1 = m.mul(first, axis=0).astype(bool)
        m2 = m & ~m1
        print(
            f"  >= {x:>2}%  n={n:>7}  P={hit[m].stack().mean():5.1%}"
            f" [{hit[m1].stack().mean():5.1%}/{hit[m2].stack().mean():5.1%}]"
            f"  ab20={ab20[m].stack().mean() * 1e4:+5.0f}bp"
            f" [{ab20[m1].stack().mean() * 1e4:+4.0f}/{ab20[m2].stack().mean() * 1e4:+4.0f}]"
            f"  vol={vol[m].stack().mean():.0%}"
        )


def main():
    data, _ = load()
    c = data["Close"]
    c = c[c.index >= "2018-01-01"]
    combined(c, "S&P500")
    five = [t for t in FIVE if t in c.columns]
    combined(c[five], "AI 5")


if __name__ == "__main__":
    main()
