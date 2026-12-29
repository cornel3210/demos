"""Gamma scalping: long ATM straddle (17 trading days), delta-hedged daily (or when |delta drift| > band). Per-share P&L as % of spot."""
import os
import numpy as np
from math import erf, sqrt, exp, log, pi
from price_pressure.signal_screen import load

R = 0.04
N = 17
OPT_COST = float(os.environ.get("OPT_COST", "0.0005"))  # per option leg at entry, fraction of spot
HEDGE_COST = float(os.environ.get("HEDGE_COST", "0.0002"))  # per share traded, fraction
Nc = lambda x: 0.5 * (1 + erf(x / sqrt(2)))


def bs(kind, S, K, T, s):
    if T <= 1e-9:
        return max(S - K, 0.0) if kind == "c" else max(K - S, 0.0)
    d1 = (log(S / K) + (R + 0.5 * s * s) * T) / (s * sqrt(T))
    d2 = d1 - s * sqrt(T)
    return S * Nc(d1) - K * exp(-R * T) * Nc(d2) if kind == "c" else K * exp(-R * T) * Nc(-d2) - S * Nc(-d1)


def straddle_delta(S, K, T, s):
    if T <= 1e-9:
        return 0.0
    d1 = (log(S / K) + (R + 0.5 * s * s) * T) / (s * sqrt(T))
    return 2 * Nc(d1) - 1


def scalp(path, iv, hedge_every=1):
    S0 = path[0]
    K = S0
    prem = bs("c", S0, K, N / 252, iv) + bs("p", S0, K, N / 252, iv)
    cash = -prem - OPT_COST * S0 * 2
    pos = 0.0  # shares held (short when we hedge long delta)
    for d in range(0, N):
        S = path[d]
        if d % hedge_every == 0:
            tgt = -straddle_delta(S, K, (N - d) / 252, iv)
            cash -= (tgt - pos) * S + abs(tgt - pos) * S * HEDGE_COST
            pos = tgt
    S = path[N]
    cash += pos * S + bs("c", S, K, 0, iv) + bs("p", S, K, 0, iv)
    return cash / S0 * 100


def mc(rv, ivr, n=4000, df=5, seed=2, hedge_every=1):
    rng = np.random.default_rng(seed)
    z = rng.standard_t(df, size=(n, N)) / sqrt(df / (df - 2))
    p = 100 * np.exp(np.cumsum(np.hstack([np.zeros((n, 1)), rv / sqrt(252) * z - 0.5 * rv ** 2 / 252]), axis=1))
    x = np.array([scalp(q, rv * ivr, hedge_every) for q in p])
    return x


if __name__ == "__main__":
    print(f"== Monte Carlo, realizata 40%, IV = r x realizata (prima straddle ~ {0.8 * 0.4 * sqrt(N / 252) * 100:.1f}% din spot la r=1)")
    for r in (0.9, 1.0, 1.1, 1.2):
        for he in (1, 3):
            x = mc(0.40, r, hedge_every=he)
            print(f"IV/RV={r:.1f} hedge la {he} zi: P(win) {np.mean(x>0)*100:4.1f}%  mean {x.mean():6.2f}%  med {np.median(x):6.2f}%  p5 {np.percentile(x,5):6.2f}%  best {x.max():6.2f}%")
    data, _ = load()
    for tk in ("META",):
        S = data["Close"][tk].dropna()
        S = S[S.index >= "2017-06-01"]
        rv = (np.log(S).diff().rolling(20).std() * np.sqrt(252)).values
        print(f"\n== Istoric {tk}, cicluri de {N} zile, IV = m x rv20 (rv20 inainte de intrare)")
        for m in (1.0, 1.1, 1.2):
            x = []
            for i in range(160, len(S) - N, N):
                if np.isnan(rv[i]) or S.index[i] < np.datetime64("2018-01-01"):
                    continue
                p = S.values[i:i + N + 1]
                x.append(scalp(p / p[0] * 100, max(rv[i] * m, 0.12)))
            x = np.array(x)
            print(f"IV={m:.1f} x rv20: cicluri {len(x)}  P(win) {np.mean(x>0)*100:4.1f}%  mean {x.mean():6.2f}%  med {np.median(x):6.2f}%  p5 {np.percentile(x,5):6.2f}%  best {x.max():6.2f}%")
