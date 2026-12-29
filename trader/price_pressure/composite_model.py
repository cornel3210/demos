"""Walk-forward composite model: all signals -> boosted ranker of 20d abnormal return, yearly retrain."""

import warnings

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor

from price_pressure.signal_screen import load, signal_library

warnings.filterwarnings("ignore")
H = 20
COST = 0.0010
TEST_START = 2020
TOP = 0.1


def stats(x, per_year):
    x = x.dropna()
    mu, sd = x.mean() * per_year, x.std() * np.sqrt(per_year)
    return mu, sd, mu / sd if sd > 0 else np.nan, x.mean() / x.std() * np.sqrt(len(x))


def main():
    data, sectors = load()
    c, o = data["Close"], data["Open"]
    sigs = dict(signal_library(data, sectors))
    names = list(sigs)
    ranks = {k: v.rank(axis=1, pct=True).astype("float32") for k, v in sigs.items()}
    raw = c.shift(-H) / o.shift(-1) - 1
    target = raw.sub(raw.mean(axis=1), axis=0).rank(axis=1, pct=True)
    idx = c.index
    train_rows = np.arange(260, len(idx) - H - 2, 5)
    pred_rows = np.arange(260, len(idx) - H - 2, H)
    pred_rows = pred_rows[idx[pred_rows].year >= TEST_START]

    def table(rows):
        parts = []
        for r in rows:
            df = pd.DataFrame({k: ranks[k].iloc[r] for k in names})
            df["y"] = target.iloc[r]
            df["date"] = idx[r]
            parts.append(df.dropna(subset=["y"]))
        return pd.concat(parts)

    res = []
    prev_long = set()
    for year in range(TEST_START, idx[-1].year + 1):
        rows_p = pred_rows[idx[pred_rows].year == year]
        if len(rows_p) == 0:
            continue
        cutoff = idx[rows_p[0]] - pd.Timedelta(days=40)
        tr = table([r for r in train_rows if idx[r] < cutoff])
        model = HistGradientBoostingRegressor(
            max_depth=3, learning_rate=0.05, max_iter=150, min_samples_leaf=500, l2_regularization=5
        )
        model.fit(tr[names].fillna(0.5), tr["y"])
        for r in rows_p:
            x = pd.DataFrame({k: ranks[k].iloc[r] for k in names}).dropna(thresh=len(names) // 2)
            p = pd.Series(model.predict(x.fillna(0.5)), index=x.index)
            k = max(int(len(p) * TOP), 5)
            long, short = set(p.nlargest(k).index), set(p.nsmallest(k).index)
            fwd = raw.iloc[r].dropna()
            ew = fwd.mean()
            lg = fwd.reindex(list(long)).mean()
            sh = fwd.reindex(list(short)).mean()
            turn = 1 - len(long & prev_long) / max(len(long), 1)
            prev_long = long
            res.append(
                dict(
                    date=idx[r],
                    ew=ew,
                    long=lg - 2 * COST * turn,
                    short_leg=sh,
                    ls=lg - sh - 4 * COST,
                )
            )
        print(year, "done", flush=True)
    df = pd.DataFrame(res).set_index("date")
    df["long_excess"] = df["long"] - df["ew"]
    ppy = 252 / H
    print(f"\n{len(df)} periods, {df.index[0].date()}..{df.index[-1].date()}  (net, per-20d periods)")
    for col in ("ew", "long", "long_excess", "ls"):
        mu, sd, sh, t = stats(df[col], ppy)
        print(f"{col:12s} ann.ret={mu:7.1%} vol={sd:6.1%} sharpe={sh:5.2f} t={t:5.2f}")
    print("\nby year, long vs equal-weight (20d-period mean x 12.6):")
    by = df.groupby(df.index.year)[["ew", "long", "ls"]].mean() * ppy
    print(by.round(3))
    df.to_csv("runs/composite_model.csv")


if __name__ == "__main__":
    main()
