"""Parameter sweep for the walk-forward composite ranker (horizon x portfolio size x model x cost)."""

import itertools
import warnings

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.linear_model import Ridge

from price_pressure.signal_screen import load, signal_library

warnings.filterwarnings("ignore")
HORIZONS = (5, 20, 60)
TOPS = (0.02, 0.05, 0.1, 0.2)
COSTS = (0.0005, 0.0010, 0.0020)
TEST_START = 2020
MODELS = {
    "gbm_d2": lambda: HistGradientBoostingRegressor(
        max_depth=2, learning_rate=0.05, max_iter=100, min_samples_leaf=1000, l2_regularization=10
    ),
    "gbm_d4": lambda: HistGradientBoostingRegressor(
        max_depth=4, learning_rate=0.05, max_iter=200, min_samples_leaf=300, l2_regularization=5
    ),
    "ridge": lambda: Ridge(alpha=1000.0),
}


def sharpe(x, per_year):
    x = x.dropna()
    return x.mean() / x.std() * np.sqrt(per_year) if x.std() > 0 else np.nan


def main():
    data, sectors = load()
    c, o = data["Close"], data["Open"]
    sigs = dict(signal_library(data, sectors))
    names = list(sigs)
    ranks = {k: v.rank(axis=1, pct=True).astype("float32") for k, v in sigs.items()}
    idx = c.index
    rows_out = []
    for H in HORIZONS:
        raw = c.shift(-H) / o.shift(-1) - 1
        target = raw.sub(raw.mean(axis=1), axis=0).rank(axis=1, pct=True)
        train_rows = np.arange(260, len(idx) - H - 2, max(H // 4, 1) * 2)
        pred_rows = np.arange(260, len(idx) - H - 2, H)
        pred_rows = pred_rows[idx[pred_rows].year >= TEST_START]

        def table(rows, ranks=ranks, target=target):
            parts = []
            for r in rows:
                df = pd.DataFrame({k: ranks[k].iloc[r] for k in names})
                df["y"] = target.iloc[r]
                parts.append(df.dropna(subset=["y"]))
            return pd.concat(parts)

        preds = {m: {} for m in MODELS}
        for year in range(TEST_START, idx[-1].year + 1):
            rows_p = pred_rows[idx[pred_rows].year == year]
            if len(rows_p) == 0:
                continue
            cutoff = idx[rows_p[0]] - pd.Timedelta(days=int(H * 1.5) + 5)
            tr = table([r for r in train_rows if idx[r] < cutoff]).fillna(0.5)
            for m, make in MODELS.items():
                model = make().fit(tr[names], tr["y"])
                for r in rows_p:
                    x = pd.DataFrame({k: ranks[k].iloc[r] for k in names})
                    x = x.dropna(thresh=len(names) // 2).fillna(0.5)
                    if len(x) < 50:
                        continue
                    preds[m][r] = pd.Series(model.predict(x), index=x.index)
        ppy = 252 / H
        for m, top in itertools.product(MODELS, TOPS):
            for cost in COSTS:
                prev, out = set(), []
                for r, p in preds[m].items():
                    k = max(int(len(p) * top), 5)
                    long, short = set(p.nlargest(k).index), set(p.nsmallest(k).index)
                    fwd = raw.iloc[r].dropna()
                    turn = 1 - len(long & prev) / max(len(long), 1)
                    prev = long
                    lg = fwd.reindex(list(long)).mean() - 2 * cost * turn
                    sh = fwd.reindex(list(short)).mean()
                    out.append((fwd.mean(), lg, lg - sh - 2 * cost))
                a = pd.DataFrame(out, columns=["ew", "long", "ls"])
                rows_out.append(
                    dict(
                        H=H,
                        model=m,
                        top=top,
                        cost=cost,
                        ew_sharpe=sharpe(a["ew"], ppy),
                        long_sharpe=sharpe(a["long"], ppy),
                        excess_ann=(a["long"] - a["ew"]).mean() * ppy,
                        excess_t=sharpe(a["long"] - a["ew"], len(a)),
                        ls_ann=a["ls"].mean() * ppy,
                        ls_sharpe=sharpe(a["ls"], ppy),
                    )
                )
        print("horizon", H, "done", flush=True)
    res = pd.DataFrame(rows_out)
    res.to_csv("runs/composite_sweep.csv", index=False)
    pd.set_option("display.width", 200)
    mid = res[res["cost"] == 0.0010]
    print("\n=== cost 10 bps/side ===")
    print(mid.round(3).to_string(index=False))
    print("\nshare of configs with positive long-excess:", (res["excess_ann"] > 0).mean().round(2))
    print("share with excess t>=2:", (res["excess_t"] >= 2).mean().round(2))
    print("share with long-short Sharpe>0.5:", (res["ls_sharpe"] > 0.5).mean().round(2))


if __name__ == "__main__":
    main()
