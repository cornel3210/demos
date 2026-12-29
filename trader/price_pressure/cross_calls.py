"""Approximate (Black-Scholes) long-call test of the MA20/MA50 upward signal vs random entries.
Premium = ATM call, 45 DTE, IV = 1.15 x 20d realized vol, r=4%, 3% of premium spread paid on each side."""
import numpy as np
import pandas as pd
from math import erf, sqrt
from price_pressure.signal_screen import load

data, _ = load()
c = data["Close"]
c = c[c.index >= "2018-01-01"].dropna(axis=1, thresh=1500)
ma20, ma50, ma150 = c.rolling(20).mean(), c.rolling(50).mean(), c.rolling(150).mean()
gap = ma20 / ma50 - 1
speed = gap - gap.shift(5)
valid = (ma150.notna() & speed.notna()).values
up = (gap > 0).values
closing = (up & (speed < -0.005).values)
sig = up & ~closing & valid
vol = (np.log(c).diff().rolling(20).std() * np.sqrt(252) * 1.15).values
P = c.values
R, DTE, SPREAD, MAXHOLD, FIXED = 0.04, 45, 0.03, 30, 15


def ncdf(x):
    return 0.5 * (1 + np.vectorize(erf)(x / sqrt(2))) if np.ndim(x) else 0.5 * (1 + erf(x / sqrt(2)))


def call(S, K, T, s):
    d1 = (np.log(S / K) + (R + 0.5 * s * s) * T) / (s * sqrt(T))
    d2 = d1 - s * sqrt(T)
    return S * ncdf(d1) - K * np.exp(-R * T) * ncdf(d2)


def trade(j, t_entry, t_exit):
    s0, s1 = vol[t_entry, j], vol[t_exit, j]
    if not (np.isfinite(s0) and np.isfinite(s1)) or s0 <= 0.05 or s1 <= 0.05:
        return None
    K = P[t_entry, j]
    p0 = call(P[t_entry, j], K, DTE / 252, s0) * (1 + SPREAD)
    p1 = call(P[t_exit, j], K, max(DTE - (t_exit - t_entry), 1) / 252, s1) * (1 - SPREAD)
    return p1 / p0 - 1, P[t_exit, j] / P[t_entry, j] - 1


rows = []
rng = np.random.default_rng(0)
dates = c.index
for j in range(P.shape[1]):
    s = sig[:, j]
    starts = np.where(s[1:] & ~s[:-1])[0] + 1  # signal turns on at close t; fill at t+1
    for t in starts:
        te = t + 1
        if te + FIXED >= len(P) or np.isnan(P[te, j]):
            continue
        k = te
        while k < len(P) - 1 and k - te < MAXHOLD and s[k]:
            k += 1
        tx = k + 1 if k + 1 < len(P) else k
        for kind, ex in (("signal entry, signal exit", tx), ("signal entry, 15d fixed", te + FIXED)):
            r = trade(j, te, ex)
            if r:
                rows.append((kind, dates[te], r[0], r[1]))
    # random entries, same fixed holding
    for te in rng.choice(np.where(valid[:, j])[0], size=min(40, valid[:, j].sum()), replace=False):
        if te + FIXED < len(P):
            r = trade(j, te, te + FIXED)
            if r:
                rows.append(("random entry, 15d fixed", dates[te], r[0], r[1]))

df = pd.DataFrame(rows, columns=["kind", "date", "opt", "stock"])
df["period"] = np.where(df.date < "2023-01-01", "2018-22", "2023+")
g = df.groupby(["kind", "period"])
out = pd.DataFrame({
    "trades": g.size(),
    "mean opt ret %": g.opt.mean() * 100,
    "median opt ret %": g.opt.median() * 100,
    "win %": g.opt.apply(lambda x: (x > 0).mean() * 100),
    "mean stock ret %": g.stock.mean() * 100,
})
pd.set_option("display.width", 200)
print(out.round(2).to_string())
