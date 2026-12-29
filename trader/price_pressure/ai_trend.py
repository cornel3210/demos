"""200-day trend filter on AI-related stocks/ETFs: backtest vs buy&hold and today's signals."""

import numpy as np
import pandas as pd
import yfinance as yf

from price_pressure.sector_trend import COST, WINDOW, perf

AI = {
    "NVDA": "GPU / accelerators",
    "AMD": "GPU / CPU",
    "AVGO": "AI networking / custom chips",
    "TSM": "Foundry",
    "ASML": "Lithography",
    "MU": "HBM memory",
    "MRVL": "Custom silicon / optics",
    "ARM": "Chip IP",
    "ANET": "AI networking",
    "SMCI": "AI servers",
    "DELL": "AI servers",
    "VRT": "Data-center power/cooling",
    "MSFT": "Hyperscaler / OpenAI",
    "GOOGL": "Hyperscaler / Gemini",
    "AMZN": "Hyperscaler / AWS",
    "META": "Hyperscaler / Llama",
    "ORCL": "Cloud / AI infra",
    "PLTR": "AI software",
    "SNOW": "Data / AI software",
    "SMH": "ETF: semiconductors",
    "AIQ": "ETF: AI & big data",
}


def main():
    px = yf.download(list(AI), start="2010-01-01", auto_adjust=True, progress=False)["Close"]
    px = px.dropna(how="all")
    sma = px.rolling(WINDOW).mean()
    above = (px > sma).where(sma.notna())
    pos = above.shift(1).fillna(0)
    ret = px.pct_change()
    strat = pos * ret - pos.diff().abs().fillna(0) * COST

    rows = []
    for t in AI:
        if t not in px or px[t].count() < WINDOW + 250:
            continue
        s = strat[t].dropna().iloc[WINDOW:]
        b = ret[t].dropna().iloc[WINDOW:]
        sc, ss, sd = perf(s)
        bc, bs, bd = perf(b)
        rows.append(
            dict(
                t=t,
                since=px[t].first_valid_index().date(),
                bh_cagr=bc,
                bh_sharpe=bs,
                bh_maxdd=bd,
                tr_cagr=sc,
                tr_sharpe=ss,
                tr_maxdd=sd,
                invested=pos[t].iloc[WINDOW:].mean(),
            )
        )
    pd.set_option("display.width", 220)
    res = pd.DataFrame(rows)
    print("=== 200d trend vs buy&hold (cash 0, 5 bps/flip) ===")
    print(res.round(3).to_string(index=False))
    print(
        f"\nmedian maxDD buy&hold {res.bh_maxdd.median():.1%} -> trend {res.tr_maxdd.median():.1%}; "
        f"median CAGR {res.bh_cagr.median():.1%} -> {res.tr_cagr.median():.1%}; "
        f"trend beats B&H CAGR in {(res.tr_cagr > res.bh_cagr).sum()}/{len(res)}, Sharpe in "
        f"{(res.tr_sharpe > res.bh_sharpe).sum()}/{len(res)}"
    )

    print(f"\n=== Signals as of {px.index[-1].date()} ===")
    out = []
    for t in AI:
        a = above[t].dropna() if t in above else pd.Series(dtype=float)
        if len(a) < 5:
            continue
        state, prev = bool(a.iloc[-1]), bool(a.iloc[-2])
        flips = a[a != a.shift()].index
        if state and not prev:
            sig = "BUY (new)"
        elif not state and prev:
            sig = "SELL (new)"
        else:
            sig = "HOLD (in)" if state else "STAY OUT"
        out.append(
            dict(
                t=t,
                role=AI[t],
                close=round(px[t].iloc[-1], 2),
                sma200=round(sma[t].iloc[-1], 2),
                dist=f"{px[t].iloc[-1] / sma[t].iloc[-1] - 1:+.1%}",
                signal=sig,
                since=flips[-1].date() if len(flips) else a.index[0].date(),
            )
        )
    print(pd.DataFrame(out).to_string(index=False))
    np.seterr(all="ignore")


if __name__ == "__main__":
    main()
