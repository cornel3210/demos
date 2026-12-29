"""Risk-managed SPY: trend filter + volatility targeting, cash earns CASH_Y. Signal at close t, applied to t+1 return. Cost per unit turnover."""
import numpy as np
import pandas as pd
from price_pressure.signal_screen import load

data, _ = load()
S = data["SPY"].dropna()
r = S.pct_change().fillna(0)
ma20, ma50, ma150 = S.rolling(20).mean(), S.rolling(50).mean(), S.rolling(150).mean()
rv = r.rolling(20).std() * np.sqrt(252)
CASH_Y, COST = 0.035 / 252, 0.0002


def stats(w, name):
    w = w.shift(1).fillna(0)  # decide at close t, earn t+1
    ret = w * r + (1 - w) * CASH_Y - w.diff().abs().fillna(0) * COST
    out = {"name": name}
    for lab, m in (("all", slice(None)), ("<=2021", ret.index < "2022-01-01"), ("2022+", ret.index >= "2022-01-01")):
        x = ret[m]
        e = (1 + x).cumprod()
        out[f"CAGR {lab}"] = (e.iloc[-1] ** (252 / len(x)) - 1) * 100
        out[f"DD {lab}"] = ((e.cummax() - e) / e.cummax()).max() * 100
        out[f"Sh {lab}"] = x.mean() / x.std() * np.sqrt(252)
    out["avg exp"] = w.mean() * 100
    return out


tr150 = (S > ma150).astype(float)
tr3 = ((ma20 > ma50) & (ma50 > ma150)).astype(float)
tr_soft = ((S > ma150).astype(float) + (ma50 > ma150).astype(float) + (ma20 > ma50).astype(float)) / 3
volt = lambda tgt, cap=1.0: (tgt / rv).clip(upper=cap)
rows = [
    stats(pd.Series(1.0, index=S.index), "B&H"),
    stats(tr150, "Price>MA150"),
    stats(tr3, "MA20>50>150"),
    stats(tr_soft, "soft trend (3 votes)"),
    stats(volt(0.10), "vol target 10% (max 1x)"),
    stats(volt(0.10) * tr150, "vol10 x Price>MA150"),
    stats(volt(0.12) * tr_soft, "vol12 x soft trend"),
    stats(volt(0.15, 1.5) * tr_soft, "vol15 (max 1.5x) x soft trend"),
]
pd.set_option("display.width", 250)
print(pd.DataFrame(rows).round(2).to_string(index=False))
