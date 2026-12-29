"""Conditional probabilities P(dd>=10% / >=20% within 60d | A & B & C & D) with
A: ext20>=a, B: ext50>=b, C: ext100>=c, D: ext200>=d (percent above each moving average)."""

import warnings

import numpy as np
import pandas as pd

from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
N = 60
TIERS = [(5, 10, 15, 20), (10, 20, 30, 40), (15, 30, 45, 60), (20, 40, 60, 80)]
FIVE = ["NVDA", "GOOGL", "MSFT", "META", "TSLA"]


def vals(df, mask):
    v = df.values[mask.values]
    return v[~np.isnan(v)]


def main():
    data, _ = load()
    c = data["Close"]
    c = c[c.index >= "2018-01-01"]
    for label, cols in (("S&P500 (467)", list(c.columns)), ("AI 5", [t for t in FIVE if t in c.columns])):
        x = c[cols]
        ext = {w: (x / x.rolling(w).mean() - 1) * 100 for w in (20, 50, 100, 200)}
        fmin = x[::-1].shift(1).rolling(N, min_periods=N).min()[::-1]
        dd = fmin / x - 1
        ok = dd.notna() & ext[200].notna()
        half = pd.DataFrame(
            np.repeat((x.index < x.index[len(x) // 2])[:, None], x.shape[1], 1), index=x.index, columns=x.columns
        )
        print(f"\n=== {label} ===")
        for h, hm in (("H1", half), ("H2", ~half)):
            d = vals(dd, ok & hm)
            print(f"baza {h}: P10={(d <= -0.10).mean():.1%} P20={(d <= -0.20).mean():.1%} n={len(d)}")
        for a, b, cc, d_ in TIERS:
            conds = [
                (f"M20>+{a}%", ext[20] >= a),
                (f"M20>+{a}% & M50>+{b}%", (ext[20] >= a) & (ext[50] >= b)),
                (f"M20>+{a}% & M50>+{b}% & M100>+{cc}%", (ext[20] >= a) & (ext[50] >= b) & (ext[100] >= cc)),
                (
                    f"M20>+{a}% & M50>+{b}% & M100>+{cc}% & M200>+{d_}%",
                    (ext[20] >= a) & (ext[50] >= b) & (ext[100] >= cc) & (ext[200] >= d_),
                ),
            ]
            for name, m in conds:
                parts = []
                for h, hm in (("H1", half), ("H2", ~half)):
                    d = vals(dd, ok & m & hm)
                    if len(d) < 30:
                        parts.append(f"{h}: n={len(d)}")
                    else:
                        parts.append(f"{h}: P10={(d <= -0.10).mean():.0%} P20={(d <= -0.20).mean():.0%} n={len(d)}")
                print(f"  {name:<52} " + " | ".join(parts))


if __name__ == "__main__":
    main()
