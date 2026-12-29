"""For each stock: every >=10% decline from a swing high (retracement 10-20%, reversal >=20%),
with the 20/50/100/200d averages at the top and at the bottom of the move."""

import time
import warnings

import pandas as pd
import yfinance as yf

warnings.filterwarnings("ignore")
TICKERS = ["NVDA", "GOOGL", "MSFT", "META", "TSLA"]
THRESH = 0.10
REVERSAL = 0.20
SINCE = "2019-01-01"


def download(t):
    for _ in range(5):
        c = yf.download(t, start="2014-01-01", auto_adjust=True, progress=False)["Close"].squeeze().dropna()
        if len(c) > 1000:
            return c
        time.sleep(3)
    raise RuntimeError(t)


def swings(c):
    """Zigzag on closes: list of (peak_date, trough_date) for declines >= THRESH."""
    out = []
    peak_i, peak = 0, c.iloc[0]
    trough_i, trough = None, None
    for i, p in enumerate(c.values):
        if trough is None:
            if p > peak:
                peak_i, peak = i, p
            elif p <= peak * (1 - THRESH):
                trough_i, trough = i, p
        elif p < trough:
            trough_i, trough = i, p
        elif p >= trough * (1 + THRESH):
            out.append((peak_i, trough_i))
            peak_i, peak, trough_i, trough = i, p, None, None
    if trough is not None:
        out.append((peak_i, trough_i))
    return out


def main():
    rows = []
    for t in TICKERS:
        c = download(t)
        ma = {w: c.rolling(w).mean() for w in (20, 50, 100, 200)}
        for pi, ti in swings(c):
            d_peak, d_tr = c.index[pi], c.index[ti]
            if d_peak < pd.Timestamp(SINCE) or pd.isna(ma[200].iloc[pi]):
                continue
            depth = c.iloc[ti] / c.iloc[pi] - 1
            row = dict(
                ticker=t,
                kind="REVERSAL" if depth <= -REVERSAL else "retracement",
                peak=d_peak.date(),
                trough=d_tr.date(),
                days=ti - pi,
                depth=depth,
            )
            for tag, i in (("top", pi), ("bot", ti)):
                row[f"{tag}_px"] = c.iloc[i]
                for w in (20, 50, 100, 200):
                    row[f"{tag}_ma{w}"] = ma[w].iloc[i]
            rows.append(row)
    df = pd.DataFrame(rows)
    df.to_csv("runs/retracement_ma.csv", index=False)
    pd.set_option("display.width", 250)
    pd.set_option("display.max_columns", 30)
    for t, g in df.groupby("ticker"):
        print(f"\n===== {t}: {len(g)} declines >=10% since {SINCE} "
              f"({(g.kind == 'REVERSAL').sum()} reversals >=20%) =====")
        g = g.copy()
        show = g[["kind", "peak", "trough", "days", "depth", "top_px", "top_ma20", "top_ma50", "top_ma100", "top_ma200"]]
        print("-- at the TOP (start of decline) --")
        print(show.round(2).to_string(index=False))
        show = g[["kind", "trough", "bot_px", "bot_ma20", "bot_ma50", "bot_ma100", "bot_ma200"]]
        print("-- at the BOTTOM --")
        print(show.round(2).to_string(index=False))
    for kind, g in df.groupby("kind"):
        print(f"\n### {kind} (n={len(g)}): average price vs MA at TOP / BOTTOM")
        for w in (20, 50, 100, 200):
            top = (g["top_px"] / g[f"top_ma{w}"] - 1).mean()
            bot = (g["bot_px"] / g[f"bot_ma{w}"] - 1).mean()
            top_above = (g["top_px"] > g[f"top_ma{w}"]).mean()
            bot_above = (g["bot_px"] > g[f"bot_ma{w}"]).mean()
            print(f"MA{w}: top {top:+.1%} (above {top_above:.0%}) | bottom {bot:+.1%} (above {bot_above:.0%})")


if __name__ == "__main__":
    main()
