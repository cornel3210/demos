"""Diagonal in trend direction on SPY. Long near-term ATM (call if MA20>MA50 else put), short next-term option 3% further OTM.
At near expiry: CASH = close both; ROLL = if long finished ITM keep the short leg to its own expiry (long leg intrinsic is cashed)."""
import os
import numpy as np
import pandas as pd
from price_pressure.vrp_lab import S, Sv, Vv, up, valid, bs, SLOPE, idx, metrics

SKEW, COST = float(os.environ.get("SKEW", "0.97")), float(os.environ.get("COST", "0.0002"))
N1, N2 = int(os.environ.get("N1", "10")), int(os.environ.get("N2", "20"))
FRAC = float(os.environ.get("FRAC", "0.02"))  # debit spent per trade as share of equity
EVERY = 5


def px(kind, K, Sx, vix, bars):
    s = vix * SKEW * max(0.4, 1 - SLOPE * (K / Sx - 1))
    return bs(kind, Sx, K, bars / 252, s)


def run(policy, offset=0.03, trend=True):
    eq, open_t, daily, pnls = 1.0, [], [], []
    for i in range(len(S)):
        mtm, still = 0.0, []
        for tr in open_t:
            age = i - tr["i0"]
            kind = tr["kind"]
            if tr["long_open"]:
                lv = px(kind, tr["K1"], Sv[i], Vv[i], N1 - age) if age < N1 else (max(Sv[i] - tr["K1"], 0) if kind == "c" else max(tr["K1"] - Sv[i], 0))
            else:
                lv = 0.0
            sv = px(kind, tr["K2"], Sv[i], Vv[i], N2 - age) if age < N2 else (max(Sv[i] - tr["K2"], 0) if kind == "c" else max(tr["K2"] - Sv[i], 0))
            if tr["long_open"] and age >= N1:
                itm = lv > 0
                if policy == "cash" or not itm:
                    tr["cash"] += lv - sv - COST * Sv[i] * 2  # close both
                    eq += tr["n"] * tr["cash"]
                    pnls.append(tr["n"] * tr["cash"] / tr["debit"] if False else tr["cash"] / tr["d"])
                    continue
                tr["cash"] += lv - COST * Sv[i]  # cash long, keep short
                tr["long_open"] = False
                lv = 0.0
            if age >= N2:
                tr["cash"] += -sv
                eq += tr["n"] * tr["cash"]
                pnls.append(tr["cash"] / tr["d"])
                continue
            mtm += tr["n"] * (tr["cash"] + (lv if tr["long_open"] else 0) - sv)
            still.append(tr)
        open_t = still
        daily.append(eq + mtm)
        if valid[i] and i % EVERY == 0 and i + N2 < len(S):
            kind = ("c" if up[i] else "p") if trend else "c"
            sgn = 1 if kind == "c" else -1
            K1, K2 = Sv[i], Sv[i] * (1 + sgn * offset)
            lv, sv = px(kind, K1, Sv[i], Vv[i], N1), px(kind, K2, Sv[i], Vv[i], N2)
            cash = sv - lv - COST * Sv[i] * 2
            d = max(-cash, 0.002 * Sv[i])  # capital at risk per unit (debit or a floor)
            open_t.append(dict(i0=i, kind=kind, K1=K1, K2=K2, cash=cash, long_open=True, d=d, n=FRAC * eq / d))
    return pd.Series(daily, index=idx), np.array(pnls)


if __name__ == "__main__":
    pd.set_option("display.width", 200)
    rows = []
    for pol in ("cash", "roll"):
        for tr_ in (True, False):
            for off in (0.02, 0.04):
                e, p = run(pol, off, tr_)
                rows.append(dict(policy=pol, trend=tr_, off=off, trades=len(p), win=(p > 0).mean() * 100, **metrics(e)))
    print(f"N1={N1} N2={N2} SKEW={SKEW} COST={COST}")
    print(pd.DataFrame(rows).round(2).to_string(index=False))
