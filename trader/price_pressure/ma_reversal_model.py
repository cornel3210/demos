"""P(MA20 reverses vs MA50 within h bars | gap size, bars in current state), h = 10/20/30. S&P stocks 2018+.
Part 1: empirical tables (gap bin x duration bin). Part 2: model comparison out-of-sample (train <=2021, test 2022+)."""

import warnings

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import roc_auc_score

from price_pressure.ma_cross_hazard import run_length
from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
S, L = 20, 50
HS = (10, 20, 30)
GAP_BINS = [0, 0.5, 1, 2, 3, 5, 8, 100]
DUR_BINS = [0, 10, 20, 40, 80, 10_000]
MIN_N = 300


def build():
    data, _ = load()
    c = data["Close"]
    c = c[c.index >= "2017-06-01"].dropna(axis=1, thresh=1500)
    ms, ml = c.rolling(S).mean(), c.rolling(L).mean()
    ok = (ms.notna() & ml.notna()).values
    up = (ms > ml).values & ok
    down = ~up & ok
    rl_up, rl_down = run_length(up), run_length(down)
    gap = (ms / ml - 1).values * 100
    vol = c.pct_change().rolling(20).std().values * 100
    gap5 = gap - pd.DataFrame(gap).shift(5).values  # gap momentum over 5 bars (>0 = widening)
    fut = {}
    for h in HS:
        fut[(h, "up")] = pd.DataFrame(down.astype(float)).rolling(h).max().shift(-h).values  # up state: cross below
        fut[(h, "down")] = pd.DataFrame(up.astype(float)).rolling(h).max().shift(-h).values
    rows = []
    date = np.broadcast_to(c.index.values[:, None], gap.shape)
    for state, st, rl in (("up", up, rl_up), ("down", down, rl_down)):
        m = st & (date >= np.datetime64("2018-01-01"))
        for h in HS:
            m &= ~np.isnan(fut[(h, state)])
        m &= ~np.isnan(gap5) & ~np.isnan(vol) & (vol > 0)
        df = pd.DataFrame({"date": date[m], "gap": np.abs(gap[m]), "dur": rl[m], "gap5": np.abs(gap[m]) - np.abs(gap[m] - gap5[m]),
                           "vol": vol[m], **{f"y{h}": fut[(h, state)][m] for h in HS}})
        df["gapv"] = df["gap"] / df["vol"]
        df["state"] = state
        rows.append(df)
    return pd.concat(rows, ignore_index=True)


def tables(df, state):
    d = df[df.state == state].copy()
    d["gb"] = pd.cut(d["gap"], GAP_BINS)
    d["db"] = pd.cut(d["dur"], DUR_BINS)
    for h in HS:
        n = d.pivot_table(index="gb", columns="db", values=f"y{h}", aggfunc="size", observed=True)
        p = d.pivot_table(index="gb", columns="db", values=f"y{h}", aggfunc="mean", observed=True) * 100
        p = p.where(n >= MIN_N)
        print(f"\n--- state {state.upper()} (MA20 {'above' if state == 'up' else 'below'} MA50): P(reversal within {h} bars) %, rows=gap % , cols=bars in state ---")
        print(p.round(0).to_string(na_rep="  ."))


def models(df, state):
    d = df[df.state == state]
    tr, te = d[d.date < np.datetime64("2022-01-01")], d[d.date >= np.datetime64("2022-01-01")]
    tr = tr.sample(min(len(tr), 400_000), random_state=0)
    sets = {"gap": ["gap"], "dur": ["dur"], "gap+dur": ["gap", "dur"], "gap+dur+gap5": ["gap", "dur", "gap5"], "gap/vol+dur": ["gapv", "dur"], "all": ["gap", "dur", "gap5", "vol", "gapv"]}
    print(f"\n=== state {state.upper()}: out-of-sample AUC (train<=2021 rows {len(tr):,}, test 2022+ rows {len(te):,}) ===")
    print(f"{'features':16s} " + " ".join(f"{'h=' + str(h):>7s}" for h in HS))
    for name, cols in sets.items():
        aucs = []
        for h in HS:
            m = HistGradientBoostingClassifier(max_iter=150, learning_rate=0.1, max_depth=4, random_state=0).fit(tr[cols], tr[f"y{h}"])
            aucs.append(roc_auc_score(te[f"y{h}"], m.predict_proba(te[cols])[:, 1]))
        print(f"{name:16s} " + " ".join(f"{a:7.3f}" for a in aucs))


SPEED_BINS = [-100, -1, -0.3, 0.3, 1, 100]
SPEED_LABELS = ["widening fast", "widening", "flat", "closing", "closing fast"]
BTC_BINS = [0, 3, 5, 10, 20, 40, 10_000]


def speed_tables(df, state):
    d = df[df.state == state].copy()
    d["close"] = -d["gap5"]  # pp the gap shrank over the last 5 bars (>0 = closing)
    d["gb"] = pd.cut(d["gap"], GAP_BINS)
    d["sb"] = pd.cut(d["close"], SPEED_BINS, labels=SPEED_LABELS)
    for h in HS:
        n = d.pivot_table(index="gb", columns="sb", values=f"y{h}", aggfunc="size", observed=True)
        p = d.pivot_table(index="gb", columns="sb", values=f"y{h}", aggfunc="mean", observed=True) * 100
        p = p.where(n >= MIN_N)
        print(f"\n--- state {state.upper()}: P(reversal within {h} bars) %, rows=gap %, cols=speed of gap change over last 5 bars (pp) ---")
        print(p.round(0).to_string(na_rep="  ."))
    # estimated bars-to-cross if the gap kept closing at the recent speed
    cl = d[d["close"] > 0.05].copy()
    cl["btc"] = cl["gap"] / (cl["close"] / 5)
    cl["bb"] = pd.cut(cl["btc"], BTC_BINS)
    g = cl.groupby("bb", observed=True)
    t = pd.DataFrame({"n": g.size(), **{f"P{h}": g[f"y{h}"].mean() * 100 for h in HS}})
    nc = d[d["close"] <= 0.05]
    t.loc["not closing"] = [len(nc), *[nc[f"y{h}"].mean() * 100 for h in HS]]
    print(f"\n--- state {state.upper()}: P(reversal) % by estimated bars-to-cross at current closing speed (gap / (pp closed per bar)) ---")
    print(t.round(0).to_string())


def main():
    df = build()
    for state in ("up", "down"):
        speed_tables(df, state)
    for state in ("up", "down"):
        tables(df, state)
    for state in ("up", "down"):
        models(df, state)


if __name__ == "__main__":
    main()
