"""Retracements/reversals from swing points confirmed by N bars on each side (default 15).
A swing high = highest close within +/-N days; swing low = lowest close within +/-N days.
High->next low declines >= 10% are events (10-20% retracement, >=20% reversal)."""

import sys
import time
import warnings

import pandas as pd
import yfinance as yf

warnings.filterwarnings("ignore")
TICKERS = ["NVDA", "GOOGL", "MSFT", "META", "TSLA"]
N = int(sys.argv[1]) if len(sys.argv) > 1 else 15
THRESH, REVERSAL, SINCE = 0.10, 0.20, "2019-01-01"


def download(t):
    for _ in range(6):
        c = yf.download(t, start="2014-01-01", auto_adjust=True, progress=False)["Close"].squeeze().dropna()
        if len(c) > 1000:
            return c
        time.sleep(3)
    raise RuntimeError(t)


def pivots(c):
    v = c.values
    pts = []
    for i in range(N, len(v) - N):
        w = v[i - N : i + N + 1]
        if v[i] == w.max():
            pts.append((i, "H"))
        elif v[i] == w.min():
            pts.append((i, "L"))
    seq = []
    for i, k in pts:
        if seq and seq[-1][1] == k:
            j = seq[-1][0]
            if (k == "H" and v[i] > v[j]) or (k == "L" and v[i] < v[j]):
                seq[-1] = (i, k)
        else:
            seq.append((i, k))
    return seq


def main():
    rows = []
    for t in TICKERS:
        c = download(t)
        ma = {w: c.rolling(w).mean() for w in (20, 50, 100, 200)}
        seq = pivots(c)
        for (i, k), (j, k2) in zip(seq, seq[1:]):
            if k != "H" or k2 != "L" or c.index[i] < pd.Timestamp(SINCE) or pd.isna(ma[200].iloc[i]):
                continue
            depth = c.iloc[j] / c.iloc[i] - 1
            if depth > -THRESH:
                continue
            row = dict(
                ticker=t,
                kind="REV" if depth <= -REVERSAL else "ret",
                peak=c.index[i].date(),
                trough=c.index[j].date(),
                days=j - i,
                depth=round(depth * 100),
            )
            for tag, p in (("top", i), ("bot", j)):
                for w in (20, 50, 100, 200):
                    row[f"{tag}{w}"] = round((c.iloc[p] / ma[w].iloc[p] - 1) * 100, 1)
            rows.append(row)
    df = pd.DataFrame(rows)
    df.to_csv(f"runs/retracement_ma_pivot{N}.csv", index=False)
    for t, g in df.groupby("ticker", sort=False):
        print("##", t, len(g))
        for r in g.itertuples():
            print(
                f"{r.kind} {r.peak} -> {r.trough} {r.days}d {r.depth} | "
                f"{r.top20} {r.top50} {r.top100} {r.top200} | {r.bot20} {r.bot50} {r.bot100} {r.bot200}"
            )
    print()
    for kind, g in df.groupby("kind"):
        print(kind, len(g), "mean top:", g[[f"top{w}" for w in (20, 50, 100, 200)]].mean().round(1).tolist(),
              "mean bot:", g[[f"bot{w}" for w in (20, 50, 100, 200)]].mean().round(1).tolist())


if __name__ == "__main__":
    main()
