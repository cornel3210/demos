"""Extension rules: price far above its moving averages -> P(>=10% / >=20% drawdown within 60 days).
Rules are evaluated on each half of the sample separately, using the first day of a signal cluster."""

import warnings

import numpy as np
import pandas as pd

from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
N = 60
FIVE = ["NVDA", "GOOGL", "MSFT", "META", "TSLA"]


def build(c):
    ma = {w: c.rolling(w).mean() for w in (20, 50, 100, 200)}
    ext = {w: (c / ma[w] - 1) * 100 for w in ma}
    z = {w: (c - ma[w]) / c.rolling(w).std() for w in (20, 50)}
    return ext, z


def rules(ext, z):
    return {
        "ext20>=15": ext[20] >= 15,
        "ext50>=25": ext[50] >= 25,
        "ext100>=40": ext[100] >= 40,
        "ext200>=60": ext[200] >= 60,
        "z20>=2.5": z[20] >= 2.5,
        "z50>=2.5": z[50] >= 2.5,
        "ext20>=10 & ext50>=20": (ext[20] >= 10) & (ext[50] >= 20),
        "ext20>=10 & ext50>=20 & ext100>=30": (ext[20] >= 10) & (ext[50] >= 20) & (ext[100] >= 30),
        "ext50>=20 & ext100>=30 & ext200>=40": (ext[50] >= 20) & (ext[100] >= 30) & (ext[200] >= 40),
        "any of ext20>=15, ext50>=25, ext100>=40": (ext[20] >= 15) | (ext[50] >= 25) | (ext[100] >= 40),
    }


def first_of_cluster(sig):
    prev = sig.shift(1, fill_value=False).rolling(20, min_periods=1).max().astype(bool)
    return sig & ~prev


def vals(df, mask):
    v = df.values[mask.values]
    return v[~np.isnan(v)]


def report(c, label):
    ext, z = build(c)
    fmin = c[::-1].shift(1).rolling(N, min_periods=N).min()[::-1]
    dd = fmin / c - 1
    ok = dd.notna() & ext[200].notna()
    mid = c.index[len(c) // 2]
    first = pd.Series(c.index < mid, index=c.index)
    f2 = pd.DataFrame(np.repeat(first.values[:, None], c.shape[1], 1), index=c.index, columns=c.columns)
    print(f"\n=== {label} ===")
    base = {}
    for h, m in (("H1", ok & f2), ("H2", ok & ~f2)):
        d = vals(dd, m)
        base[h] = ((d <= -0.10).mean(), (d <= -0.20).mean())
        print(f"baza {h}: P(dd>=10%)={base[h][0]:.1%}  P(dd>=20%)={base[h][1]:.1%}")
    for name, sig in rules(ext, z).items():
        sig = first_of_cluster(sig & ok)
        out = [name]
        for h, mask in (("H1", f2), ("H2", ~f2)):
            d = vals(dd, sig & mask)
            n = len(d)
            if n < 30:
                out.append(f"{h}: n={n}")
                continue
            out.append(
                f"{h}: n={n} P10={(d <= -0.10).mean():.0%} (x{(d <= -0.10).mean() / base[h][0]:.2f})"
                f" P20={(d <= -0.20).mean():.0%} (x{(d <= -0.20).mean() / base[h][1]:.2f}) med={np.median(d):.0%}"
            )
        print("  " + " | ".join(out))


def main():
    data, _ = load()
    c = data["Close"]
    c = c[c.index >= "2018-01-01"]
    report(c, "S&P500 (467)")
    five = [t for t in FIVE if t in c.columns]
    report(c[five], "AI 5")


if __name__ == "__main__":
    main()
