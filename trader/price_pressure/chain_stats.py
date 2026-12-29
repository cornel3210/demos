import yfinance as yf, numpy as np, pandas as pd
from datetime import date

today = pd.Timestamp.today().normalize()
for tk in ["SPY", "META"]:
    t = yf.Ticker(tk)
    sp = t.history(period="1d")["Close"].iloc[-1]
    rows = []
    for e in t.options:
        dte = (pd.Timestamp(e) - today).days
        if dte < 5 or dte > 70:
            continue
        ch = t.option_chain(e)
        for kind, df in (("p", ch.puts), ("c", ch.calls)):
            df = df[(df.bid > 0) & (df.ask > 0)].copy()
            df["m"] = df.strike / sp
            df = df[(df.m > 0.85) & (df.m < 1.15)]
            for _, r in df.iterrows():
                rows.append(dict(dte=dte, kind=kind, m=r.m, iv=r.impliedVolatility, mid=(r.bid + r.ask) / 2,
                                 spr=(r.ask - r.bid) / 2, oi=r.openInterest))
    d = pd.DataFrame(rows)
    d["bucket"] = (d.m * 100).round(0) / 100
    print(f"\n=== {tk} spot {sp:.2f} ===")
    for kind in "pc":
        x = d[d.kind == kind]
        piv = x[x.bucket.isin([0.94, 0.97, 1.0, 1.03, 1.06])].pivot_table(index="dte", columns="bucket", values="iv", aggfunc="mean")
        print(f"IV by DTE x moneyness ({'puts' if kind=='p' else 'calls'}):")
        print((piv * 100).round(1).iloc[::2].to_string())
    atm = d[(d.m > 0.99) & (d.m < 1.01)]
    g = atm.groupby("dte").agg(half_spread=("spr", "mean"), mid=("mid", "mean"))
    g["spr_%of_spot"] = g.half_spread / sp * 100
    print("ATM half bid/ask (per leg):")
    print(g.round(3).iloc[::2].to_string())
