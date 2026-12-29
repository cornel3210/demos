"""Oversold = price far below its 20/50/100/200d averages. What happens next? 467 stocks, 2017-2026."""

import warnings

import numpy as np
import pandas as pd

from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
WINDOWS = (20, 50, 100, 200)
HORIZONS = (5, 20)
SPLIT = "2022-01-01"


def tstat(x):
    x = x.dropna()
    return x.mean() / x.std() * np.sqrt(len(x)) if len(x) > 3 and x.std() > 0 else np.nan


def main():
    data, _ = load()
    c, o = data["Close"], data["Open"]
    z = {w: (c - c.rolling(w).mean()) / c.rolling(w).std() for w in WINDOWS}
    sma200 = c.rolling(200).mean()
    up = c > sma200
    conds = {
        "z20 < -2 (below 20d avg by 2 sd)": z[20] < -2,
        "z50 < -2": z[50] < -2,
        "z100 < -2": z[100] < -2,
        "z200 < -2": z[200] < -2,
        "below all 4 MAs": (c < c.rolling(20).mean())
        & (c < c.rolling(50).mean())
        & (c < c.rolling(100).mean())
        & (c < sma200),
        "z20<-2 AND above 200d (dip in uptrend)": (z[20] < -2) & up,
        "z20<-2 AND below 200d (dip in downtrend)": (z[20] < -2) & ~up,
        "z50<-2 AND above 200d": (z[50] < -2) & up,
        "z50<-2 AND below 200d": (z[50] < -2) & ~up,
        "z20<-2 & z50<-2 & z100<-2 (deeply oversold)": (z[20] < -2) & (z[50] < -2) & (z[100] < -2),
        "z20 > +2 (overbought)": z[20] > 2,
    }
    valid = sma200.notna()
    for h in HORIZONS:
        raw = c.shift(-h) / o.shift(-1) - 1
        ab = raw.sub(raw.mean(axis=1), axis=0)
        print(f"\n=== forward {h} trading days, entry next open, bps, per-date averages ===")
        rows = []
        for name, cond in conds.items():
            m = cond & valid & raw.notna()
            d_raw = raw.where(m).mean(axis=1).dropna()
            d_ab = ab.where(m).mean(axis=1).dropna()
            d_ab = d_ab[d_ab.index >= "2017-07-01"]
            d_raw = d_raw[d_raw.index >= "2017-07-01"]
            hit = (raw.where(m) > 0).sum().sum() / m.sum().sum()
            rows.append(
                dict(
                    condition=name,
                    events=int(m.sum().sum()),
                    raw_bps=d_raw.mean() * 1e4,
                    hit_rate=hit,
                    abn_bps=d_ab.mean() * 1e4,
                    abn_t=tstat(d_ab),
                    abn_pre22=d_ab[:SPLIT].mean() * 1e4,
                    abn_post22=d_ab[SPLIT:].mean() * 1e4,
                )
            )
        base = raw.where(valid & raw.notna()).mean(axis=1).dropna()
        base = base[base.index >= "2017-07-01"]
        print(f"baseline all stock-days: raw={base.mean() * 1e4:.0f} bps")
        print(pd.DataFrame(rows).round(2).to_string(index=False))


if __name__ == "__main__":
    main()
