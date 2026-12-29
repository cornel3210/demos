"""Entry/exit timing on AI stocks: buy a pullback inside an uptrend, exit on a trailing ATR stop. Multi-parameter."""

import itertools
import warnings

import numpy as np
import pandas as pd
import yfinance as yf

from price_pressure.ai_trend import AI
from price_pressure.sector_trend import COST, perf

warnings.filterwarnings("ignore")
PULLBACKS = (0.05, 0.08, 0.12)
STOPS = (2.0, 3.0, 4.0)
TREND = (100, 200)


def run(px, hi, lo, pullback, stop_mult, trend_win):
    c = px
    sma = c.rolling(trend_win).mean()
    high20 = c.rolling(20).max()
    tr = pd.concat([hi - lo, (hi - c.shift()).abs(), (lo - c.shift()).abs()], axis=1).max(axis=1)
    atr = tr.rolling(14).mean()
    n = len(c)
    pos = np.zeros(n)
    inpos, peak = False, 0.0
    cv, sv, hv, av = c.values, sma.values, high20.values, atr.values
    for i in range(trend_win, n - 1):
        if inpos:
            peak = max(peak, cv[i])
            if cv[i] < peak - stop_mult * av[i]:
                inpos = False
        elif cv[i] > sv[i] and cv[i] <= hv[i] * (1 - pullback):
            inpos, peak = True, cv[i]
        pos[i + 1] = 1.0 if inpos else 0.0
    pos = pd.Series(pos, index=c.index)
    r = pos * c.pct_change() - pos.diff().abs().fillna(0) * COST
    return r, pos


def main():
    tick = [t for t in AI if t != "DELL"]
    raw = yf.download(tick, start="2010-01-01", auto_adjust=False, progress=False)
    close, high, low = raw["Close"], raw["High"], raw["Low"]
    rows = []
    for pb, sm, tw in itertools.product(PULLBACKS, STOPS, TREND):
        res = []
        for t in tick:
            c = close[t].dropna()
            if len(c) < tw + 250:
                continue
            r, pos = run(c, high[t].reindex(c.index), low[t].reindex(c.index), pb, sm, tw)
            r, b = r.iloc[tw:], c.pct_change().iloc[tw:]
            sc, ss, sd = perf(r)
            bc, bs, bd = perf(b)
            res.append((sc, ss, sd, bc, bs, bd, pos.mean()))
        a = np.array(res)
        rows.append(
            dict(
                pullback=pb,
                stop_atr=sm,
                trend=tw,
                n=len(a),
                cagr=np.median(a[:, 0]),
                bh_cagr=np.median(a[:, 3]),
                sharpe=np.median(a[:, 1]),
                bh_sharpe=np.median(a[:, 4]),
                maxdd=np.median(a[:, 2]),
                bh_maxdd=np.median(a[:, 5]),
                invested=np.median(a[:, 6]),
                beats_sharpe=(a[:, 1] > a[:, 4]).mean(),
                beats_cagr=(a[:, 0] > a[:, 3]).mean(),
            )
        )
    pd.set_option("display.width", 220)
    out = pd.DataFrame(rows)
    print(out.round(3).to_string(index=False))
    print(
        f"\nconfigs beating B&H Sharpe (median): {(out.sharpe > out.bh_sharpe).mean():.0%}; "
        f"beating B&H CAGR: {(out.cagr > out.bh_cagr).mean():.0%}; "
        f"lower maxDD: {(out.maxdd > out.bh_maxdd).mean():.0%}"
    )


if __name__ == "__main__":
    main()
