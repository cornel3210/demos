"""Is the long-only cross strategy better than simply holding the same average exposure of the market?"""
import numpy as np
import pandas as pd
from price_pressure.signal_screen import load

data, _ = load()
c = data["Close"]
c = c[c.index >= "2018-01-01"].dropna(axis=1, thresh=1500)
ret = c.pct_change().fillna(0.0)
ma20, ma50, ma150 = c.rolling(20).mean(), c.rolling(50).mean(), c.rolling(150).mean()
gap = ma20 / ma50 - 1
speed = gap - gap.shift(5)
valid = ma150.notna() & speed.notna()
sig = ((gap > 0) & ~((gap > 0) & (speed < -0.005)) & valid).astype(float)
COST = 0.0005
n = sig.shape[1]
pos = sig.shift(1).fillna(0.0)
r_strat = (pos * ret).sum(axis=1) / n - pos.diff().abs().fillna(0).sum(axis=1) / n * COST
bh = (valid.shift(1).fillna(False).astype(float) * ret).sum(axis=1) / n
rows = []
for sp, ix in {"2018-22": c.index < "2023-01-01", "2023+": c.index >= "2023-01-01"}.items():
    expo = pos[ix].mean().mean()
    bh_expo = valid.shift(1).fillna(False).astype(float)[ix].mean().mean()
    series = {"cross long-only": r_strat[ix], f"B&H scaled to same exposure ({expo*100:.0f}%)": bh[ix] * expo / bh_expo, "B&H": bh[ix]}
    for name, x in series.items():
        eq = (1 + x).cumprod()
        dd = ((eq.cummax() - eq) / eq.cummax()).max()
        rows.append((sp, name, (eq.iloc[-1] ** (252 / len(x)) - 1) * 100, dd * 100, x.mean() / x.std() * np.sqrt(252)))
print(pd.DataFrame(rows, columns=["period", "strategy", "CAGR %", "maxDD %", "Sharpe"]).round(2).to_string(index=False))
