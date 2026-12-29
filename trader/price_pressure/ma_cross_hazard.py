"""P(short MA crosses below long MA within next h bars | short MA has been above long MA for d bars [, gap size]).
S&P stocks 2018+. Rows = (stock, day) where short>long now; run length d = consecutive bars with short>long."""

import warnings

import numpy as np
import pandas as pd

from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
PAIRS = [(20, 100)]
HS = (5, 10)
DUR_BINS = [0, 5, 10, 20, 40, 80, 160, 10_000]


def run_length(above):
    # consecutive True count ending at each bar, per column
    a = above.astype(int)
    cs = a.cumsum(axis=0)
    reset = np.where(~above, cs, np.nan)
    reset = pd.DataFrame(reset).ffill().fillna(0).values
    return (cs - reset) * above


def main():
    data, _ = load()
    c = data["Close"]
    c = c[c.index >= "2017-01-01"].dropna(axis=1, thresh=1500)
    for s, l in PAIRS:
        ms, ml = c.rolling(s).mean(), c.rolling(l).mean()
        above = (ms > ml).values & ms.notna().values & ml.notna().values
        rl = run_length(above)
        gap = (ms / ml - 1).values
        below = ~above & ms.notna().values & ml.notna().values
        res = {}
        for h in HS:
            # cross-down within next h bars = any future bar t+1..t+h with short<=long
            fut = pd.DataFrame(below.astype(float)).rolling(h).max().shift(-h).values
            res[h] = fut
        keep = above & (c.index.values[:, None] >= np.datetime64("2018-01-01"))
        for h in HS:
            keep &= ~np.isnan(res[h])
        d, g = rl[keep], gap[keep]
        df = pd.DataFrame({"d": d, "gap": g, **{f"p{h}": res[h][keep] for h in HS}})
        df["dur"] = pd.cut(df["d"], DUR_BINS)
        # gap relative to the typical gap at that pair, in terciles over the whole sample
        df["gapq"] = pd.qcut(df["gap"], 3, labels=["small", "mid", "large"])
        print(f"\n===== MA{s} above MA{l}  (rows {len(df):,}) =====")
        print(f"unconditional P(cross within 5/10 | above): {df['p5'].mean()*100:.1f}% / {df['p10'].mean()*100:.1f}%")
        t = df.groupby("dur", observed=True).agg(n=("p5", "size"), gap=("gap", "mean"), p5=("p5", "mean"), p10=("p10", "mean"))
        t["gap"] *= 100
        t["p5"] *= 100
        t["p10"] *= 100
        print("by duration (bars above):")
        print(t.round(1).to_string())
        t2 = df.pivot_table(index="dur", columns="gapq", values="p10", aggfunc="mean", observed=True) * 100
        print("P(cross within 10) by duration x current gap tercile:")
        print(t2.round(1).to_string())


if __name__ == "__main__":
    main()
