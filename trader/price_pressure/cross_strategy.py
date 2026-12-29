"""Long-only strategies using the MA20/MA50 gap-closing signal, equal weight across stocks, 5bp cost, fill next bar."""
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
valid = (ma150.notna() & speed.notna())
up = gap > 0
closing = up & (speed < -0.005)  # MA20 losing ground on MA50: price slowing

strats = {
    "B&H": valid,
    "long if UP": up & valid,
    "long if UP and not closing fast": up & ~closing & valid,
    "long unless (UP and closing fast)": ~closing & valid,
    "long if price>MA50 and not closing": (c > ma50) & ~closing & valid,
}
COST = 0.0005


def stats(r, ix):
    r = r[ix]
    eq = (1 + r).cumprod()
    dd = (eq.cummax() - eq) / eq.cummax()
    yrs = len(r) / 252
    return eq.iloc[-1] ** (1 / yrs) - 1, dd.max(), r.std() * np.sqrt(252)


out = []
for name, sig in strats.items():
    pos = sig.shift(1).fillna(False).astype(float)  # decide at close t, held over t+1
    turn = pos.diff().abs().fillna(0)
    held = pos.sum(axis=1).replace(0, np.nan)
    gross = (pos * ret).sum(axis=1) / pos.shape[1]
    cost = turn.sum(axis=1) / pos.shape[1] * COST
    r = (gross - cost)  # unheld capital earns 0
    for sp, ix in {"2018-22": c.index < "2023-01-01", "2023+": c.index >= "2023-01-01"}.items():
        cagr, dd, vol = stats(r, ix)
        out.append((name, sp, cagr * 100, dd * 100, vol * 100, cagr / dd, pos[ix].mean().mean() * 100))
df = pd.DataFrame(out, columns=["strategy", "period", "CAGR %", "maxDD %", "vol %", "CAGR/DD", "avg exposure %"])
pd.set_option("display.width", 200)
print(df.round(2).to_string(index=False))
