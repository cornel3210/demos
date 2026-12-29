"""Bull call spread (long ATM call, short OTM call) at the MA20/MA50 upward signal vs random entries. Black-Scholes approx."""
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
sig = up & ~(up & (speed < -0.005).values) & valid
vol = (np.log(c).diff().rolling(20).std() * np.sqrt(252) * 1.15).values
P = c.values
R, DTE, SPREAD, FIXED = 0.04, 45, float(__import__("os").environ.get("SPREAD", "0.03")), 15
OTMS = (0.03, 0.05, 0.08)


def ncdf(x):
    return 0.5 * (1 + erf(x / sqrt(2)))


def call(S, K, T, s):
    d1 = (np.log(S / K) + (R + 0.5 * s * s) * T) / (s * sqrt(T))
    return S * ncdf(d1) - K * np.exp(-R * T) * ncdf(d1 - s * sqrt(T))


def spread_ret(j, te, tx, otm):
    s0, s1 = vol[te, j], vol[tx, j]
    if not (np.isfinite(s0) and np.isfinite(s1)) or s0 <= 0.05 or s1 <= 0.05:
        return None
    S0, S1 = P[te, j], P[tx, j]
    K1, K2 = S0, S0 * (1 + otm)
    T0, T1 = DTE / 252, max(DTE - (tx - te), 1) / 252
    debit = call(S0, K1, T0, s0) * (1 + SPREAD) - call(S0, K2, T0, s0) * (1 - SPREAD)
    value = call(S1, K1, T1, s1) * (1 - SPREAD) - call(S1, K2, T1, s1) * (1 + SPREAD)
    return value / debit - 1


rows = []
rng = np.random.default_rng(0)
dates = c.index
for j in range(P.shape[1]):
    s = sig[:, j]
    entries = [("signal", t + 1) for t in np.where(s[1:] & ~s[:-1])[0] + 1]
    ok = np.where(valid[:, j])[0]
    entries += [("random", t) for t in rng.choice(ok, size=min(40, len(ok)), replace=False)] if len(ok) else []
    for kind, te in entries:
        if te + FIXED >= len(P) or np.isnan(P[te, j]):
            continue
        for otm in OTMS:
            r = spread_ret(j, te, te + FIXED, otm)
            if r is not None:
                rows.append((kind, otm, dates[te], r))

df = pd.DataFrame(rows, columns=["entry", "short strike +%", "date", "ret"])
df["period"] = np.where(df.date < "2023-01-01", "2018-22", "2023+")
df["short strike +%"] = df["short strike +%"] * 100
g = df.groupby(["short strike +%", "entry", "period"]).ret
out = pd.DataFrame({
    "trades": g.size(),
    "mean ret %": g.mean() * 100,
    "median %": g.median() * 100,
    "win %": g.apply(lambda x: (x > 0).mean() * 100),
    "p10 %": g.quantile(0.10) * 100,
})
pd.set_option("display.width", 200)
print(out.round(1).to_string())
