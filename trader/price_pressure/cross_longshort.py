"""Long when MA20>MA50 (exit when reversal signalled), short when MA20<MA50 (cover when reversal signalled)."""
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
up, dn = gap > 0, gap < 0
closing = (up & (speed < -0.005)) | (dn & (speed > 0.005))  # reversal signalled, either side
long_sig = up & ~closing & valid
short_sig = dn & ~closing & valid
COST, BORROW = 0.0005, 0.01 / 252

def run(pos):
    pos = pos.shift(1).fillna(0.0)
    n = pos.shape[1]
    r = (pos * ret).sum(axis=1) / n - pos.diff().abs().fillna(0).sum(axis=1) / n * COST
    r = r - (pos.clip(upper=0).abs().sum(axis=1) / n) * BORROW
    return r, pos

variants = {
    "B&H": valid.astype(float),
    "long only": long_sig.astype(float),
    "short only": -short_sig.astype(float),
    "long + short (your idea)": long_sig.astype(float) - short_sig.astype(float),
    "long + short, no reversal exit": (up & valid).astype(float) - (dn & valid).astype(float),
}
out = []
for name, pos in variants.items():
    r, p = run(pos)
    for sp, ix in {"2018-22": c.index < "2023-01-01", "2023+": c.index >= "2023-01-01"}.items():
        x = r[ix]
        eq = (1 + x).cumprod()
        dd = ((eq.cummax() - eq) / eq.cummax()).max()
        cagr = eq.iloc[-1] ** (252 / len(x)) - 1
        out.append((name, sp, cagr * 100, dd * 100, x.mean() / x.std() * np.sqrt(252), p[ix].abs().mean().mean() * 100))
df = pd.DataFrame(out, columns=["strategy", "period", "CAGR %", "maxDD %", "Sharpe", "avg |exposure| %"])
pd.set_option("display.width", 200)
print(df.round(2).to_string(index=False))
