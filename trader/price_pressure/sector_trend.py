"""200-day trend filter on the 11 SPDR sector ETFs + SPY: backtest and today's BUY/HOLD/SELL state."""

import numpy as np
import pandas as pd
import yfinance as yf

SECTORS = {
    "XLK": "Technology",
    "XLF": "Financials",
    "XLE": "Energy",
    "XLV": "Health Care",
    "XLY": "Consumer Discretionary",
    "XLP": "Consumer Staples",
    "XLI": "Industrials",
    "XLU": "Utilities",
    "XLB": "Materials",
    "XLRE": "Real Estate",
    "XLC": "Communication",
    "SPY": "S&P 500",
}
WINDOW = 200
COST = 0.0005


def perf(r):
    r = r.dropna()
    eq = (1 + r).cumprod()
    years = len(r) / 252
    cagr = eq.iloc[-1] ** (1 / years) - 1
    return cagr, r.mean() / r.std() * np.sqrt(252), (eq / eq.cummax() - 1).min()


def main():
    px = yf.download(list(SECTORS), start="2003-01-01", auto_adjust=True, progress=False)["Close"]
    px = px.dropna(how="all")
    sma = px.rolling(WINDOW).mean()
    above = (px > sma).where(sma.notna())
    pos = above.shift(1).fillna(0)
    ret = px.pct_change()
    cost = pos.diff().abs().fillna(0) * COST
    strat = pos * ret - cost

    rows = []
    for t in SECTORS:
        start = px[t].first_valid_index()
        s = strat[t][start:].iloc[WINDOW:]
        b = ret[t][start:].iloc[WINDOW:]
        sc, ss, sd = perf(s)
        bc, bs, bd = perf(b)
        rows.append(
            dict(
                etf=t,
                name=SECTORS[t],
                bh_cagr=bc,
                bh_maxdd=bd,
                trend_cagr=sc,
                trend_maxdd=sd,
                trend_sharpe=ss,
                invested=pos[t].iloc[WINDOW:].mean(),
                flips_per_yr=pos[t].diff().abs().sum() / (len(s) / 252),
            )
        )
    pd.set_option("display.width", 200)
    print("=== Backtest (cash earns 0, 5 bps per flip, signal at close, trade next day) ===")
    print(pd.DataFrame(rows).round(3).to_string(index=False))

    secs = [t for t in SECTORS if t != "SPY"]
    common = ret[secs].dropna().index[WINDOW:]
    pf_t = strat[secs].loc[common].mean(axis=1)
    pf_b = ret[secs].loc[common].mean(axis=1)
    print(f"\nEqual-weight of 11 sectors since {common[0].date()}:")
    for lab, r in (("buy&hold", pf_b), ("200d trend", pf_t)):
        c, s, d = perf(r)
        print(f"  {lab:11s} CAGR={c:.1%} Sharpe={s:.2f} maxDD={d:.1%}")

    print(f"\n=== Signals as of {px.index[-1].date()} ===")
    out = []
    for t in SECTORS:
        a = above[t].dropna()
        state = bool(a.iloc[-1])
        prev = bool(a.iloc[-2])
        flipped = a[a != a.shift()].index
        last_flip = flipped[-1] if len(flipped) else a.index[0]
        if state and not prev:
            sig = "BUY (new)"
        elif not state and prev:
            sig = "SELL (new)"
        else:
            sig = "HOLD (in)" if state else "STAY OUT"
        out.append(
            dict(
                etf=t,
                name=SECTORS[t],
                close=round(px[t].iloc[-1], 2),
                sma200=round(sma[t].iloc[-1], 2),
                dist=f"{px[t].iloc[-1] / sma[t].iloc[-1] - 1:+.1%}",
                signal=sig,
                since=last_flip.date(),
            )
        )
    print(pd.DataFrame(out).to_string(index=False))


if __name__ == "__main__":
    main()
