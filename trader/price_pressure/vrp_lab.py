"""Volatility-selling lab on SPY (IV ~ VIX x SKEW). Multiple structures / filters, one harness.
All legs are priced by Black-Scholes, marked to market daily, held to expiry (HOLD bars), weekly entries.
Max loss is computed exactly from the expiry payoff, trades are sized so max loss = RISK x equity."""
import os
import numpy as np
import pandas as pd
from math import erf, sqrt, exp, log

from price_pressure.signal_screen import load

data, _ = load()
S = data["SPY"].dropna()
V = data["VIX"].reindex(S.index).ffill() / 100
idx = S.index
Sv, Vv = S.values, V.values
ma20, ma50, ma150 = S.rolling(20).mean(), S.rolling(50).mean(), S.rolling(150).mean()
gap = ma20 / ma50 - 1
speed = gap - gap.shift(5)
ret = np.log(S).diff()
rv5, rv20 = ret.rolling(5).std() * np.sqrt(252), ret.rolling(20).std() * np.sqrt(252)
valid = (ma150.notna() & rv20.notna()).values
up = (ma20 > ma50).values
uptrend = ((ma20 > ma50) & (ma50 > ma150) & ~(speed < -0.005)).values
downtrend = ((ma20 < ma50) & (ma50 < ma150)).values
vix_minus_rv = (V - rv20).values
R, HOLD, EVERY = 0.04, 21, 5
GRID = np.linspace(0.6, 1.4, 321)


def N(x):
    return 0.5 * (1 + erf(x / sqrt(2)))


def bs(kind, Sx, K, T, s):
    if T <= 0:
        return max(Sx - K, 0.0) if kind == "c" else max(K - Sx, 0.0)
    d1 = (log(Sx / K) + (R + 0.5 * s * s) * T) / (s * sqrt(T))
    d2 = d1 - s * sqrt(T)
    if kind == "c":
        return Sx * N(d1) - K * exp(-R * T) * N(d2)
    return K * exp(-R * T) * N(-d2) - Sx * N(-d1)


def legs_for(structure, sp, W, off=0.0):
    ks = sp * (1 - (0 if structure == "ps_plus_cs" else off))  # off>0: short strike OTM (below spot), off<0: ITM
    if structure == "putspread":
        return [("p", ks, -1), ("p", ks - W * sp, +1)]
    if structure == "callspread":
        return [("c", ks, -1), ("c", ks + W * sp, +1)]
    if structure == "ps_plus_cs":  # ATM put spread + OTM call spread (opposite side)
        return [("p", sp, -1), ("p", sp * (1 - W), +1), ("c", sp * (1 + off), -1), ("c", sp * (1 + off + W), +1)]
    if structure == "naked_put":
        return [("p", ks, -1)]
    if structure == "fly":
        return [("p", ks, -1), ("p", ks - W * sp, +1), ("c", ks, -1), ("c", ks + W * sp, +1)]
    raise ValueError(structure)


SLOPE = float(os.environ.get("SLOPE", "4.5"))  # smile from real chains: IV x (1 - SLOPE*(K/S-1))


def value(legs, Sx, T, vix, skew, wing_skew):
    tot = 0.0
    for kind, K, q in legs:
        s = vix * skew * max(0.4, 1 - SLOPE * (K / Sx - 1)) * (wing_skew if (q > 0 and kind == "p") else 1.0)
        tot += q * bs(kind, Sx, K, T, s)
    return tot


def payoff_at_expiry(legs, Sx):
    return sum(q * (max(Sx - K, 0.0) if kind == "c" else max(K - Sx, 0.0)) for kind, K, q in legs)


def backtest(chooser, skew=0.92, cost=0.0004, wing_skew=1.0, risk=0.01, hold=HOLD, every=EVERY, tp=None, sl=None, brk=None, roll=False):
    """chooser(i) -> (structure, width) or None"""
    eq, open_t, daily, trade_pnl, new_t = 1.0, [], [], [], []
    for i in range(len(S)):
        mtm, still = 0.0, []
        for tr in open_t:
            rem = hold - (i - tr["i0"])
            val = value(tr["legs"], Sv[i], max(rem, 0) / 252, Vv[i], skew, wing_skew)
            pnl = tr["n"] * (tr["cash"] + val)
            closed = rem <= 0
            if not closed:
                cur = tr["cash"] + val
                hit = (tp is not None and cur >= tp * tr["cash"]) or (sl is not None and cur <= -sl * tr["cash"]) \
                    or (brk is not None and Sv[i] < tr["s0"] * (1 - brk))
                if hit:
                    pnl -= tr["n"] * cost * Sv[i] * len(tr["legs"])
                    closed = True
            if closed:
                eq += pnl
                trade_pnl.append(pnl / tr["cap"])
                if roll and rem <= 0 and pnl < 0 and not tr.get("rolled"):
                    v0 = value(tr["legs"], Sv[i], hold / 252, Vv[i], skew, wing_skew)
                    c2 = -v0 - cost * Sv[i] * len(tr["legs"]) * 2
                    w2 = min(c2 + payoff_at_expiry(tr["legs"], Sv[i] * g) for g in GRID)
                    if c2 > 0 and w2 < 0:
                        new_t.append(dict(i0=i, legs=tr["legs"], cash=c2, n=min(tr["n"], risk * eq / -w2), cap=risk * eq, s0=Sv[i], rolled=True))
            else:
                mtm += pnl
                still.append(tr)
        open_t = still + new_t; new_t = []
        daily.append(eq + mtm)
        if valid[i] and i % every == 0 and i + hold < len(S):
            ch = chooser(i)
            if ch is None:
                continue
            structure, W = ch[0], ch[1]
            off = ch[2] if len(ch) > 2 else 0.0
            sp = Sv[i]
            legs = legs_for(structure, sp, W, off)
            v0 = value(legs, sp, hold / 252, Vv[i], skew, wing_skew)
            cash = -v0 - cost * sp * len(legs)  # cash received on entry (v0<0 for credit)
            worst = min(cash + payoff_at_expiry(legs, sp * g) for g in (GRID[GRID >= 0.8] if structure == "naked_put" else GRID))
            if cash <= 0 or worst >= 0:
                continue
            n = risk * eq / -worst
            open_t.append(dict(i0=i, legs=legs, cash=cash, n=n, cap=risk * eq, s0=sp))
    return pd.Series(daily, index=idx), np.array(trade_pnl)


def metrics(e):
    r = e.pct_change().fillna(0)
    m = S.pct_change().fillna(0).reindex(r.index)
    yrs = len(e) / 252
    dd = ((e.cummax() - e) / e.cummax()).max()
    sh = lambda x: x.mean() / x.std() * np.sqrt(252) if x.std() > 0 else 0
    b = np.cov(r, m)[0, 1] / m.var()
    a, bb = r[r.index < "2022-01-01"], r[r.index >= "2022-01-01"]
    return dict(CAGR=(e.iloc[-1] ** (1 / yrs) - 1) * 100, DD=dd * 100, Sharpe=sh(r), Sh_tr=sh(a), Sh_te=sh(bb),
                beta=b, alpha=(r.mean() - b * m.mean()) * 252 * 100)


HYP = {
    "N1 naked put 3% OTM (20% stress)": lambda i: ("naked_put", 0.0, 0.03),
    "N2 naked put 6% OTM (20% stress)": lambda i: ("naked_put", 0.0, 0.06),

    "D1 ps + cs +8%": lambda i: ("ps_plus_cs", 0.02, 0.08),
    "D2 ps + cs +10%": lambda i: ("ps_plus_cs", 0.02, 0.10),

    "C1 ps + call spread +2% OTM": lambda i: ("ps_plus_cs", 0.02, 0.02),
    "C2 ps + call spread +4% OTM": lambda i: ("ps_plus_cs", 0.02, 0.04),
    "C3 ps + call spread +6% OTM": lambda i: ("ps_plus_cs", 0.02, 0.06),
    "C4 ps(VIX-RV>3) + cs +4%": lambda i: ("ps_plus_cs", 0.02, 0.04) if vix_minus_rv[i] > 0.03 else None,
    "C5 ps 1% OTM": lambda i: ("putspread", 0.02, 0.01),
    "C6 ps 1% OTM + cs +4%": lambda i: ("ps_plus_cs", 0.02, 0.04) if False else ("putspread", 0.02, 0.01),

    "H1 put spread ATM w2%": lambda i: ("putspread", 0.02),
    "H2 put spread, VIX-RV>3pts": lambda i: ("putspread", 0.02) if vix_minus_rv[i] > 0.03 else None,
    "H3 iron fly w2%": lambda i: ("fly", 0.02),
    "H4 iron fly w3%": lambda i: ("fly", 0.03),
    "H5 iron fly w2%, VIX-RV>3pts": lambda i: ("fly", 0.02) if vix_minus_rv[i] > 0.03 else None,
    "H6 trend switch: put spread up / call spread down": lambda i: ("putspread", 0.02) if up[i] else ("callspread", 0.02),
    "H7 put spread when up, fly when not up": lambda i: ("putspread", 0.02) if up[i] else ("fly", 0.02),
    "H8 put spread, VIX in [13,30]": lambda i: ("putspread", 0.02) if 0.13 <= Vv[i] <= 0.30 else None,
    "H9 put spread, skip if rv5>1.5*rv20 (vol rising)": lambda i: None if rv5.values[i] > 1.5 * rv20.values[i] else ("putspread", 0.02),
}

if __name__ == "__main__":
    skew, cost = float(os.environ.get("SKEW", "0.92")), float(os.environ.get("COST", "0.0004"))
    names = os.environ.get("ONLY")
    KW = {k: float(os.environ[k.upper()]) for k in ("tp", "sl", "brk") if os.environ.get(k.upper())}
    KW["roll"] = bool(os.environ.get("ROLL"))
    rows = []
    for name, ch in HYP.items():
        if names and not any(n in name for n in names.split(",")):
            continue
        e, t = backtest(ch, skew=skew, cost=cost, **KW, hold=int(os.environ.get("HOLDD", HOLD)), every=int(os.environ.get("EVERYD", EVERY)))
        m = metrics(e)
        rows.append({"hypothesis": name, "trades": len(t), "win %": (t > 0).mean() * 100 if len(t) else 0, **m})
    b = (S / S.iloc[0])
    rows.append({"hypothesis": "SPY B&H", **metrics(b), "trades": 0, "win %": 0})
    pd.set_option("display.width", 250)
    print(f"SKEW={skew} COST={cost}")
    print(pd.DataFrame(rows).round(2).to_string(index=False))







