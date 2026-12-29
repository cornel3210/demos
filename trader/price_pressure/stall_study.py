"""Stall study: after an extended trend stalls, does volume separate 'pause' from 'opposition'?

Event: trend over TREND bars >= MIN_Z sigma-sqrt(T). Stall: progress with the trend over the last
STALL bars below STALL_Z sigma-sqrt(S). Volume level = mean volume of the stall bars / 60-bar mean.
Outcomes: reversal-first (sigma-sqrt(H) against before with, H bars) and signed forward return
with the trend. Reported per direction because bull-market drift confounds direction.
"""

import sys
from pathlib import Path

import numpy as np
import pandas as pd

TREND, STALL, H = 10, 3, 10
MIN_Z, STALL_Z = 1.5, 0.5


def first_hit(close, scale, direction, horizon):
    against = np.full(close.shape, np.inf)
    along = np.full(close.shape, np.inf)
    logc = np.log(close)
    for k in range(1, horizon + 1):
        move = (logc.shift(-k) - logc) / scale * direction
        valid = move.notna().to_numpy()
        against = np.where((move <= -1).to_numpy() & valid & np.isinf(against), k, against)
        along = np.where((move >= 1).to_numpy() & valid & np.isinf(along), k, along)
    out = np.where(against < along, 1.0, np.where(along < against, 0.0, np.nan))
    return pd.DataFrame(out, index=close.index, columns=close.columns)


def month_ci(frame, column, n=300, seed=0):
    rng = np.random.default_rng(seed)
    groups = [
        g[column].to_numpy()
        for _, g in frame.groupby(frame.index.get_level_values(0).to_period("M"))
    ]
    means = []
    for _ in range(n):
        pick = np.concatenate([groups[i] for i in rng.integers(0, len(groups), len(groups))])
        means.append(np.nanmean(pick))
    return np.percentile(means, [2.5, 97.5])


def main(
    data_dir="data/sector_universe/daily",
    cache="runs/daily_ohlcv.pkl",
    proxy="volume",
    stall_z=STALL_Z,
):
    raw = pd.read_pickle(cache)
    tickers = [
        t for t in (p.stem for p in Path(data_dir).glob("*.csv")) if t in raw["Close"].columns
    ]
    c, v = raw["Close"][tickers], raw["Volume"][tickers].replace(0, np.nan)
    r = np.log(c).diff()
    sigma = r.ewm(span=30).std()
    trend = np.log(c / c.shift(TREND)) / (sigma * np.sqrt(TREND))
    d = np.sign(trend).where(trend.abs() >= MIN_Z)
    progress = np.log(c / c.shift(STALL)) / (sigma * np.sqrt(STALL)) * d
    if proxy == "volume":
        vol_level = v.rolling(STALL).mean() / v.rolling(60).mean()
    else:
        day_range = np.log(raw["High"][tickers] / raw["Low"][tickers])
        vol_level = day_range.rolling(STALL).mean() / sigma
    label = first_hit(c, sigma * np.sqrt(H), d, H)
    forward = np.log(c.shift(-H) / c) / (sigma * np.sqrt(H)) * d
    table = pd.DataFrame(
        {
            k: f.stack(future_stack=True)
            for k, f in {
                "d": d,
                "progress": progress,
                "vol": vol_level,
                "rev": label,
                "fwd": forward,
            }.items()
        }
    ).dropna(subset=["d", "progress", "vol", "rev"])
    table["stalled"] = table["progress"] < stall_z
    print(
        f"trend events {len(table)}, stalled {int(table['stalled'].sum())} (progress < {stall_z}σ over {STALL} bars)"
    )

    groups = {"no stall (trend still running)": ~table["stalled"]}
    stalled = table[table["stalled"]]
    q = stalled["vol"].rank(pct=True)
    groups["stall, LOW volume (bottom third)  = pause"] = table.index.isin(
        stalled[q <= 1 / 3].index
    )
    groups["stall, MID volume"] = table.index.isin(stalled[(q > 1 / 3) & (q < 2 / 3)].index)
    groups["stall, HIGH volume (top third)    = opposition"] = table.index.isin(
        stalled[q >= 2 / 3].index
    )
    groups["stall, very high volume (top 10%)"] = table.index.isin(stalled[q >= 0.9].index)

    for direction, name in ((1, "after UP-trends"), (-1, "after DOWN-trends")):
        print(f"\n{name}: reversal-first rate and forward return in trend direction (σ√{H})")
        for label_, mask in groups.items():
            sub = table[mask & (table["d"] == direction)]
            if len(sub) < 50:
                continue
            lo, hi = month_ci(sub, "rev")
            print(
                f"  {label_:<48} n={len(sub):5d}  reversal {100 * sub['rev'].mean():5.1f}% "
                f"[{100 * lo:4.1f},{100 * hi:4.1f}]  fwd {sub['fwd'].mean():+.2f}"
            )


if __name__ == "__main__":
    main(*sys.argv[1:4])
