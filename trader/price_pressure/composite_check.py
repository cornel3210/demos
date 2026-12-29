"""Is the composite edge just a high-risk tilt? Compare with/without risk-family features and a naive vol portfolio."""

import warnings

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor

from price_pressure.signal_screen import load, signal_library

warnings.filterwarnings("ignore")
H, TOP, COST, TEST_START = 20, 0.05, 0.0010, 2020
RISK = (
    "vol_",
    "atr",
    "idio",
    "downside",
    "beta",
    "max_ret",
    "min_ret",
    "price_level",
    "amihud",
    "dollar_volume",
    "skew",
    "range",
)


def ann_sharpe(x):
    return x.mean() / x.std() * np.sqrt(252 / H)


def main():
    data, sectors = load()
    c, o = data["Close"], data["Open"]
    sigs = dict(signal_library(data, sectors))
    ranks = {k: v.rank(axis=1, pct=True).astype("float32") for k, v in sigs.items()}
    all_names = list(sigs)
    safe = [n for n in all_names if not n.startswith(RISK)]
    print(f"{len(all_names)} features, {len(safe)} after removing risk family")
    idx = c.index
    raw = c.shift(-H) / o.shift(-1) - 1
    target = raw.sub(raw.mean(axis=1), axis=0).rank(axis=1, pct=True)
    train_rows = np.arange(260, len(idx) - H - 2, 10)
    pred_rows = np.arange(260, len(idx) - H - 2, H)
    pred_rows = pred_rows[idx[pred_rows].year >= TEST_START]
    vol_rank = ranks["vol_60"]
    out = {}
    for label, names in (("all", all_names), ("no_risk", safe)):
        recs, prev = [], set()
        for year in range(TEST_START, idx[-1].year + 1):
            rp = pred_rows[idx[pred_rows].year == year]
            if len(rp) == 0:
                continue
            cutoff = idx[rp[0]] - pd.Timedelta(days=35)
            parts = []
            for r in train_rows:
                if idx[r] >= cutoff:
                    continue
                df = pd.DataFrame({k: ranks[k].iloc[r] for k in names})
                df["y"] = target.iloc[r]
                parts.append(df.dropna(subset=["y"]))
            tr = pd.concat(parts).fillna(0.5)
            model = HistGradientBoostingRegressor(
                max_depth=4, learning_rate=0.05, max_iter=200, min_samples_leaf=300, l2_regularization=5
            ).fit(tr[names], tr["y"])
            for r in rp:
                x = pd.DataFrame({k: ranks[k].iloc[r] for k in names})
                x = x.dropna(thresh=len(names) // 2).fillna(0.5)
                fwd = raw.iloc[r].dropna()
                if len(x) < 50 or len(fwd) < 50:
                    continue
                p = pd.Series(model.predict(x), index=x.index)
                k = max(int(len(p) * TOP), 5)
                lg = set(p.nlargest(k).index)
                turn = 1 - len(lg & prev) / k
                prev = lg
                vr = vol_rank.iloc[r].reindex(list(lg)).mean()
                naive = set(vol_rank.iloc[r].dropna().nlargest(k).index)
                recs.append(
                    dict(
                        date=idx[r],
                        ew=fwd.mean(),
                        long=fwd.reindex(list(lg)).mean() - 2 * COST * turn,
                        naive_vol=fwd.reindex(list(naive)).mean() - 2 * COST,
                        vol_rank_of_longs=vr,
                    )
                )
        out[label] = pd.DataFrame(recs).set_index("date")
    base = out["all"]
    for label, d in out.items():
        ex = d["long"] - d["ew"]
        beta = np.polyfit(d["ew"], d["long"], 1)[0]
        resid = d["long"] - beta * d["ew"]
        print(
            f"\n[{label}] long Sharpe={ann_sharpe(d['long']):.2f} (ew {ann_sharpe(d['ew']):.2f}) "
            f"excess ann={ex.mean() * 252 / H:.1%} t={ex.mean() / ex.std() * np.sqrt(len(ex)):.2f} "
            f"beta={beta:.2f} alpha(after beta) ann={resid.mean() * 252 / H:.1%} "
            f"t={resid.mean() / resid.std() * np.sqrt(len(resid)):.2f} avg vol-rank of longs={d['vol_rank_of_longs'].mean():.2f}"
        )
        print((d[["ew", "long"]].groupby(d.index.year).mean() * 252 / H).round(3).T.to_string())
    nv = base["naive_vol"] - base["ew"]
    print(
        f"\n[naive top-vol {TOP:.0%}] Sharpe={ann_sharpe(base['naive_vol']):.2f} "
        f"excess ann={nv.mean() * 252 / H:.1%} t={nv.mean() / nv.std() * np.sqrt(len(nv)):.2f}"
    )


if __name__ == "__main__":
    main()
