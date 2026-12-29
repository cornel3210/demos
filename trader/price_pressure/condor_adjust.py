"""Iron condor with continuous adjustment rules. Compare: no adjust / recenter both sides / roll only threatened side.
Cash-flow accounting per share; BS repricing with time decay; cost per leg as fraction of spot."""
import os
import numpy as np
import pandas as pd
from math import erf, sqrt, exp, log
from price_pressure.signal_screen import load

R = 0.04
COST = float(os.environ.get("COST", "0.0005"))
N = 17  # trading days to expiry
D, W = float(os.environ.get("D", "0.04")), float(os.environ.get("W", "0.05"))  # short strike distance, spread width (fraction of spot)
MAXADJ = int(os.environ.get("MAXADJ", "4"))
Nc = lambda x: 0.5 * (1 + erf(x / sqrt(2)))


def bs(kind, S, K, T, s):
    if T <= 1e-9:
        return max(S - K, 0.0) if kind == "c" else max(K - S, 0.0)
    d1 = (log(S / K) + (R + 0.5 * s * s) * T) / (s * sqrt(T))
    d2 = d1 - s * sqrt(T)
    return S * Nc(d1) - K * exp(-R * T) * Nc(d2) if kind == "c" else K * exp(-R * T) * Nc(-d2) - S * Nc(-d1)


def side_legs(side, S):
    if side == "p":
        return [("p", S * (1 - D), -1), ("p", S * (1 - D - W), +1)]
    return [("c", S * (1 + D), -1), ("c", S * (1 + D + W), +1)]


def val(legs, S, T, iv):
    return sum(q * bs(k, S, K, T, iv) for k, K, q in legs)


def simulate(path, iv, thr, mode):
    """path[0]=entry spot, len N+1. iv: array len N+1. returns (pnl per share, n_adj)"""
    S = path[0]
    sides = {"p": side_legs("p", S), "c": side_legs("c", S)}
    cash = -sum(val(l, S, N / 252, iv[0]) + COST * S * 2 * 1 for l in sides.values())
    # cost counted per leg: 4 legs
    cash = -sum(val(l, S, N / 252, iv[0]) for l in sides.values()) - COST * S * 4
    ref, nadj = S, 0
    for d in range(1, N):
        S = path[d]
        if thr is not None and nadj < MAXADJ and abs(S / ref - 1) >= thr:
            T = (N - d) / 252
            todo = ["p", "c"] if mode == "both" else ["c" if S > ref else "p"]
            for sd in todo:
                cash += val(sides[sd], S, T, iv[d]) - COST * S * 2  # close
                sides[sd] = side_legs(sd, S)
                cash -= val(sides[sd], S, T, iv[d]) + COST * S * 2  # open
            ref, nadj = S, nadj + 1
    S = path[N]
    cash += sum(-q * 0 for _ in [])  # noop
    cash += sum(q * bs(k, S, K, 0, iv[N]) for l in sides.values() for k, K, q in l)
    return cash, nadj


def stats(pnl, S0, label, nadj):
    x = np.array(pnl) / S0 * 100  # % of spot, per share
    maxloss_ref = W * 100  # one spread width as % of spot
    print(f"{label:30s} P(win) {np.mean(x>0)*100:5.1f}%  mean {x.mean():6.2f}%  med {np.median(x):6.2f}%  p5 {np.percentile(x,5):7.2f}%  worst {x.min():7.2f}%  "
          f"mean/width {x.mean()/maxloss_ref*100:6.1f}%  adj {np.mean(nadj):.2f}")


def mc(vol, iv_level=0.44, n=6000, df=5, seed=1):
    rng = np.random.default_rng(seed)
    z = rng.standard_t(df, size=(n, N)) / sqrt(df / (df - 2))
    paths = 100 * np.exp(np.cumsum(np.hstack([np.zeros((n, 1)), vol / sqrt(252) * z - 0.5 * vol ** 2 / 252]), axis=1))
    iv = np.full(N + 1, iv_level)
    print(f"\n== Monte Carlo: vol realizata {vol:.2f}, IV {iv_level:.2f}, D={D:.0%} W={W:.0%}, cost/picior {COST:.2%}")
    for lab, thr, mode in [("fara ajustare", None, "both"), ("recentrez ambele la 1%", 0.01, "both"), ("recentrez ambele la 2%", 0.02, "both"),
                            ("recentrez ambele la 3%", 0.03, "both"), ("ruleaza doar latura la 1%", 0.01, "one"),
                            ("ruleaza doar latura la 2%", 0.02, "one"), ("ruleaza doar latura la 3%", 0.03, "one")]:
        res = [simulate(p, iv, thr, mode) for p in paths]
        stats([r[0] for r in res], 100, lab, [r[1] for r in res])


def hist(tk="META"):
    data, _ = load()
    S = data["Close"][tk].dropna()
    S = S[S.index >= "2017-06-01"]
    rv = (np.log(S).diff().rolling(20).std() * np.sqrt(252)).values
    ivm = float(os.environ.get("IVMULT", "1.15"))
    print(f"\n== Istoric {tk}, cicluri de {N} zile fara suprapunere, IV = {ivm} x rv20")
    labs = [("fara ajustare", None, "both"), ("recentrez ambele la 2%", 0.02, "both"), ("ruleaza doar latura la 2%", 0.02, "one"),
            ("recentrez ambele la 3%", 0.03, "both"), ("ruleaza doar latura la 3%", 0.03, "one")]
    for lab, thr, mode in labs:
        pnl, nadj, base = [], [], []
        for i in range(160, len(S) - N, N):
            if np.isnan(rv[i]) or S.index[i] < pd.Timestamp("2018-01-01"):
                continue
            p = S.values[i:i + N + 1]
            iv = np.full(N + 1, max(rv[i] * ivm, 0.12))
            r, a = simulate(p / p[0] * 100, iv, thr, mode)
            pnl.append(r); nadj.append(a)
        stats(pnl, 100, lab, nadj)
        eq = np.cumsum(np.array(pnl) / 100 / (W * 100 / 100))  # in units of spread width
        print(f"{'':30s} cumulative P&L in spread-widths over {len(pnl)} cycles: {eq[-1]:.1f}  (max drawdown {np.max(np.maximum.accumulate(eq)-eq):.1f})")


if __name__ == "__main__":
    for v in (0.36, 0.44):
        mc(v)
    hist("META")
    hist("SPY")
