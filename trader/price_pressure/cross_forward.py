"""Do high-probability MA20/MA50 cross setups predict forward PRICE moves (not just the cross)?"""
import numpy as np
import pandas as pd
from price_pressure.signal_screen import load

data, _ = load()
c = data["Close"]
c = c[c.index >= "2018-01-01"].dropna(axis=1, thresh=1500)
ma20, ma50 = c.rolling(20).mean(), c.rolling(50).mean()
gap = ma20 / ma50 - 1
speed = gap - gap.shift(5)
H = 10
fwd = c.shift(-H) / c - 1
cross_in_h = (np.sign(gap).shift(-H) != np.sign(gap)) & gap.shift(-H).notna()
mkt = fwd.mean(axis=1)  # equal-weight market forward return, to look at excess

up, dn = gap > 0, gap < 0
setups = {
    "UP, gap<2%, closing fast (speed<-0.5pp)": up & (gap < 0.02) & (speed < -0.005),
    "UP, gap<2%, widening/flat": up & (gap < 0.02) & (speed >= -0.001),
    "DOWN, gap>-2%, closing fast (speed>+0.5pp)": dn & (gap > -0.02) & (speed > 0.005),
    "DOWN, gap>-2%, widening/flat": dn & (gap > -0.02) & (speed <= 0.001),
    "all days": gap.notna() & speed.notna(),
}
splits = {"2018-2022": c.index < "2023-01-01", "2023+": c.index >= "2023-01-01"}
rows = []
for name, m in setups.items():
    for sp, ix in splits.items():
        mm = m.loc[ix]
        f = fwd.loc[ix].where(mm)
        ex = f.sub(mkt.loc[ix], axis=0)
        v = f.stack()
        e = ex.stack()
        cr = cross_in_h.loc[ix].where(mm).stack().astype(float)
        rows.append((name, sp, len(v), cr.mean() * 100, v.mean() * 100, np.median(v) * 100, (v > 0).mean() * 100, e.mean() * 100))
df = pd.DataFrame(rows, columns=["setup", "period", "n", "P(cross in 10) %", "mean fwd10 %", "median %", "up %", "excess vs mkt %"])
pd.set_option("display.width", 220)
print(df.round(2).to_string(index=False))
