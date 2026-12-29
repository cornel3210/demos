"""'Best variant' on a single stock: ATM put credit spread (w=2%) + call credit spread 6% OTM, 21 bars, weekly entries.
Whole contracts (x100), start capital 10k. IV proxy = IVMULT x 20d realized vol (no real chain data)."""
import os
import numpy as np
import pandas as pd
from price_pressure.signal_screen import load
from price_pressure.vrp_lab import value, legs_for, payoff_at_expiry, GRID

TICK = os.environ.get("TICK", "META")
CAP0 = float(os.environ.get("CAP", "10000"))
IVMULT = float(os.environ.get("IVMULT", "1.15"))
COST = float(os.environ.get("COST", "0.0010"))  # per leg, fraction of spot (single stocks are wider than SPY)
MAXRISK = float(os.environ.get("MAXRISK", "0.15"))  # max loss of one trade as share of equity
HOLD, EVERY, W, OFF = 21, 5, 0.02, 0.06
START = os.environ.get("START", "2018-01-01")

data, _ = load()
S = data["Close"][TICK].dropna()
S = S[S.index >= "2017-06-01"]
rv = (np.log(S).diff().rolling(20).std() * np.sqrt(252))
iv = (rv * IVMULT).values
Sv = S.values
idx = S.index
eq, open_t, daily, log = CAP0, [], [], []
for i in range(len(S)):
    mtm, still = 0.0, []
    for tr in open_t:
        rem = HOLD - (i - tr["i0"])
        val = value(tr["legs"], Sv[i], max(rem, 0) / 252, iv[i], 1.0, 1.0)
        pnl = tr["n"] * 100 * (tr["cash"] + val)
        if rem <= 0:
            eq += pnl
            log.append((idx[tr["i0"]], tr["n"], tr["cash"] * tr["n"] * 100, pnl))
        else:
            mtm += pnl
            still.append(tr)
    open_t = still
    daily.append(eq + mtm)
    if i % EVERY == 0 and i + HOLD < len(S) and not np.isnan(iv[i]) and idx[i] >= pd.Timestamp(START):
        sp = Sv[i]
        em = iv[i] * np.sqrt(HOLD / 252)  # expected move; SPY ref: W=0.43 EM, OFF=1.3 EM
        legs = legs_for("ps_plus_cs", sp, 0.43 * em, 1.3 * em)
        cash = -value(legs, sp, HOLD / 252, iv[i], 1.0, 1.0) - COST * sp * len(legs)
        worst = min(cash + payoff_at_expiry(legs, sp * g) for g in GRID)
        if cash <= 0 or worst >= 0:
            continue
        n = int(MAXRISK * eq // (-worst * 100))
        if n >= 1:
            open_t.append(dict(i0=i, legs=legs, cash=cash, n=n))

e = pd.Series(daily, index=idx)
e = e[e.index >= pd.Timestamp(START)]
bh = S[S.index >= pd.Timestamp(START)]
bh = bh / bh.iloc[0] * CAP0
yrs = len(e) / 252
dd = lambda x: ((x.cummax() - x) / x.cummax()).max() * 100
print(f"{TICK}  IVMULT={IVMULT} COST={COST} MAXRISK={MAXRISK}  {e.index[0].date()}..{e.index[-1].date()}")
print(f"Strategie : {CAP0:.0f} -> {e.iloc[-1]:.0f}  ({(e.iloc[-1]/CAP0-1)*100:.1f}%, CAGR {((e.iloc[-1]/CAP0)**(1/yrs)-1)*100:.1f}%, maxDD {dd(e):.1f}%)")
print(f"Buy&Hold  : {CAP0:.0f} -> {bh.iloc[-1]:.0f}  ({(bh.iloc[-1]/CAP0-1)*100:.1f}%, CAGR {((bh.iloc[-1]/CAP0)**(1/yrs)-1)*100:.1f}%, maxDD {dd(bh):.1f}%)")
t = pd.DataFrame(log, columns=["date", "contracts", "credit$", "pnl$"])
print(f"Trades {len(t)}, win {(t['pnl$']>0).mean()*100:.0f}%, avg {t['pnl$'].mean():.0f}$, worst {t['pnl$'].min():.0f}$, best {t['pnl$'].max():.0f}$")
print("PnL pe an ($):")
print(e.groupby(e.index.year).last().diff().fillna(e.groupby(e.index.year).last().iloc[0] - CAP0).round(0).to_string())

