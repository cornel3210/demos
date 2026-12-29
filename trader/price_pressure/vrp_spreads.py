"""Put credit spreads on SPY (IV ~ VIX), weekly entries, 30 calendar days (~21 bars) to expiry, defined risk.
Filters: SPY MA20>MA50>MA150 and MA20/50 not closing fast; VIX above trailing realized vol (variance risk premium).
Daily mark-to-market with Black-Scholes. Parameters fixed a priori (no fitting)."""
import os
import numpy as np
import pandas as pd
from math import erf, sqrt, exp, log
from price_pressure.signal_screen import load

data, _ = load()
S = data["SPY"].dropna()
V = data["VIX"].reindex(S.index).ffill() / 100
idx = S.index
ma20, ma50, ma150 = S.rolling(20).mean(), S.rolling(50).mean(), S.rolling(150).mean()
gap = ma20 / ma50 - 1
speed = gap - gap.shift(5)
rv20 = np.log(S).diff().rolling(20).std() * np.sqrt(252)
uptrend = ((ma20 > ma50) & (ma50 > ma150) & ~(speed < -0.005)).values
vrp = (V - rv20 > 0.0).values
valid = ma150.notna().values & rv20.notna().values

HOLD = 21
K_SD = float(os.environ.get("K_SD", "1.0"))        # short strike distance in expected-move units
WIDTH = float(os.environ.get("WIDTH", "0.05"))      # spread width as fraction of spot
RISK = float(os.environ.get("RISK", "0.01"))        # max loss per trade as fraction of equity
SKEW = float(os.environ.get("SKEW", "1.0"))         # IV multiplier on OTM puts (1 = flat, conservative)
COST = float(os.environ.get("COST", "0.0002"))      # per leg, fraction of spot, paid at entry
EVERY = 5
R = 0.04


def N(x):
    return 0.5 * (1 + erf(x / sqrt(2)))


def put(Sx, K, T, s):
    if T <= 0:
        return max(K - Sx, 0.0)
    d1 = (log(Sx / K) + (R + 0.5 * s * s) * T) / (s * sqrt(T))
    return K * exp(-R * T) * N(-(d1 - s * sqrt(T))) - Sx * N(-d1)


def spread_val(Sx, Ks, Kl, T, vix):
    s = vix * SKEW
    return put(Sx, Ks, T, s) - put(Sx, Kl, T, s * 1.0)  # value of the spread (short Ks, long Kl)


def run(rule):
    eq = 1.0
    open_t, daily = [], []
    trades = []
    for i in range(len(S)):
        # mark-to-market
        mtm = 0.0
        still = []
        for tr in open_t:
            rem = HOLD - (i - tr["i0"])
            val = spread_val(S.iloc[i], tr["Ks"], tr["Kl"], max(rem, 0) / 252, V.iloc[i])
            if rem <= 0:
                eq += tr["n"] * (tr["credit"] - val)  # realize
                trades.append(tr["n"] * (tr["credit"] - val) / tr["risk_cap"])
            else:
                mtm += tr["n"] * (tr["credit"] - val)
                still.append(tr)
        open_t = still
        daily.append(eq + mtm)
        if valid[i] and i % EVERY == 0 and i + HOLD < len(S) and rule(i):
            sp, v = S.iloc[i], V.iloc[i]
            Ks = sp * exp(-K_SD * v * sqrt(HOLD / 252))
            Kl = Ks - WIDTH * sp
            T = HOLD / 252
            credit = spread_val(sp, Ks, Kl, T, v) - 2 * COST * sp
            if credit <= 0:
                continue
            max_loss = (Ks - Kl) - credit
            n = RISK * eq / max_loss
            open_t.append(dict(i0=i, Ks=Ks, Kl=Kl, credit=credit, n=n, risk_cap=RISK * eq))
    return pd.Series(daily, index=idx), pd.Series(trades)


def stats(e):
    r = e.pct_change().fillna(0)
    yrs = len(e) / 252
    dd = ((e.cummax() - e) / e.cummax()).max()
    return (e.iloc[-1] ** (1 / yrs) - 1) * 100, dd * 100, r.mean() / r.std() * np.sqrt(252)


def split_sharpe(e):
    r = e.pct_change().fillna(0)
    a, b = r[r.index < "2022-01-01"], r[r.index >= "2022-01-01"]
    return a.mean() / a.std() * np.sqrt(252), b.mean() / b.std() * np.sqrt(252)


def beta_alpha(e):
    r = e.pct_change().fillna(0)
    m = S.pct_change().fillna(0).reindex(r.index)
    b = np.cov(r, m)[0, 1] / m.var()
    return b, (r.mean() - b * m.mean()) * 252 * 100, np.corrcoef(r, m)[0, 1]


rules = {
    "always": lambda i: True,
    "uptrend (MA20>MA50>MA150, not closing)": lambda i: uptrend[i],
    "VIX > realized vol": lambda i: vrp[i],
    "uptrend + VIX>realized": lambda i: uptrend[i] and vrp[i],
}
res, curves = [], {}
for name, rule in rules.items():
    e, t = run(rule)
    curves[name] = e
    c, d, sh = stats(e)
    s1, s2 = split_sharpe(e)
    be, al, co = beta_alpha(e)
    res.append((name, len(t), (t > 0).mean() * 100 if len(t) else 0, c, d, sh, s1, s2, be, al, t.min() * 100 if len(t) else 0))
bh = S / S.iloc[0]
c, d, sh = stats(bh)
s1, s2 = split_sharpe(bh)
res.append(("SPY buy & hold", 0, 0, c, d, sh, s1, s2, 1.0, 0.0, 0))
pd.set_option("display.width", 220)
print(f"K_SD={K_SD} WIDTH={WIDTH} SKEW={SKEW} RISK={RISK} COST={COST}")
print(pd.DataFrame(res, columns=["strategy", "trades", "win %", "CAGR %", "maxDD %", "Sharpe", "Sh<=2021", "Sh 2022+", "beta", "alpha %/yr", "worst"]).round(2).to_string(index=False))
if os.environ.get("YEARS"):
    yr = pd.DataFrame({k: v.groupby(v.index.year).last() / v.groupby(v.index.year).first() - 1 for k, v in {**curves, "SPY B&H": bh}.items()}) * 100
    print(yr.round(1).to_string())
