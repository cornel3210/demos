"""Length (in bars) of uninterrupted intervals where MA20 > MA50 ("up") and MA20 < MA50 ("down"), S&P stocks 2018+.
Only complete intervals (a cross at both ends) are counted; the first/last interval of each stock is censored and dropped."""

import warnings

import numpy as np
import pandas as pd

from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
S, L = 20, 50
BINS = [0, 1, 2, 3, 5, 10, 20, 40, 60, 80, 120, 160, 250, 10_000]


def intervals(c):
    ms, ml = c.rolling(S).mean(), c.rolling(L).mean()
    valid = (ms.notna() & ml.notna()).values
    up = (ms > ml).values
    idx = c.index.values >= np.datetime64("2018-01-01")
    out = {True: [], False: []}
    for j in range(c.shape[1]):
        v = valid[:, j] & idx
        if v.sum() < 300:
            continue
        s = up[v, j]
        change = np.flatnonzero(s[1:] != s[:-1]) + 1
        bounds = np.concatenate([[0], change, [len(s)]])
        lens = np.diff(bounds)
        states = s[bounds[:-1]]
        for ln, st in list(zip(lens, states))[1:-1]:
            out[bool(st)].append(ln)
    return {k: np.array(v) for k, v in out.items()}


def main():
    data, _ = load()
    c = data["Close"]
    c = c[c.index >= "2017-06-01"].dropna(axis=1, thresh=1500)
    res = intervals(c)
    qs = [5, 10, 25, 50, 75, 90, 95]
    rows = {}
    for name, arr in (("MA20 > MA50 (up)", res[True]), ("MA20 < MA50 (down)", res[False])):
        rows[name] = {"n": len(arr), "mean": arr.mean(), **{f"p{q}": np.percentile(arr, q) for q in qs}, "max": arr.max()}
    print(f"complete intervals, MA{S} vs MA{L}, bars:")
    print(pd.DataFrame(rows).T.round(1).to_string())
    print("\ndistribution of interval length (% of intervals), bars:")
    labels = [f"{a+1}-{b}" if b < 10_000 else f">{a}" for a, b in zip(BINS[:-1], BINS[1:])]
    d = {}
    for name, arr in (("up", res[True]), ("down", res[False])):
        h = pd.Series(pd.cut(arr, BINS, labels=labels)).value_counts(sort=False)
        d[name] = (h / h.sum() * 100).round(1)
    t = pd.DataFrame(d)
    t["cum up"] = t["up"].cumsum().round(1)
    t["cum down"] = t["down"].cumsum().round(1)
    print(t.to_string())
    for name, arr in (("up", res[True]), ("down", res[False])):
        print(f"{name}: share of total TIME spent in intervals longer than 40 bars: {arr[arr > 40].sum() / arr.sum() * 100:.0f}%")


if __name__ == "__main__":
    main()
