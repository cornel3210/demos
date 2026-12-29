"""META 590/560 put spread + short 620 call, vs the user's adjustment after +$10 in 2 days, vs defined-risk alternative.
Monte Carlo, Student-t returns, BS repricing of adjustment legs. Per-share P&L at expiry (x100 per contract)."""
import numpy as np
from math import erf, sqrt, exp, log
from scipy.stats import norm

S0, DTE_CAL, N_TD = 589.82, 24, 17
R = 0.04
rng = np.random.default_rng(1)


def bs(kind, S, K, T, s):
    T = max(T, 1e-9)
    d1 = (np.log(S / K) + (R + 0.5 * s * s) * T) / (s * np.sqrt(T))
    d2 = d1 - s * np.sqrt(T)
    if kind == "c":
        return S * norm.cdf(d1) - K * np.exp(-R * T) * norm.cdf(d2)
    return K * np.exp(-R * T) * norm.cdf(-d2) - S * norm.cdf(-d1)


def payoff(kind, S, K):
    return np.maximum(S - K, 0) if kind == "c" else np.maximum(K - S, 0)


def paths(vol, n, start_S, steps, df=5, drift=0.0):
    z = rng.standard_t(df, size=(n, steps)) / sqrt(df / (df - 2))
    ret = drift + vol / sqrt(252) * z - 0.5 * vol ** 2 / 252
    return start_S * np.exp(np.cumsum(ret, axis=1))


def run(vol, n=200000, cond=True, iv=0.44, half=0.15):
    # base position credit (real quotes): put spread 590/560 = 11.55, short 620C = 15.25
    base_credit = 11.55 + 15.25
    steps = 15 if cond else N_TD
    start = S0 + 10 if cond else S0
    T_rem = 22 / 365 if cond else DTE_CAL / 365
    P = paths(vol, n, start, steps)
    ST = P[:, -1]
    base = base_credit - payoff("c", ST, 620) - payoff("p", ST, 590) + payoff("p", ST, 560)
    # base position mark-to-market at adjustment time (cond) is path-free: adjustment legs priced at start
    Sa = start
    # adjustment: +630C, -650C, +690P, -675P, -670P, +655P (price at BS, pay half-spread per leg)
    legs = [("c", 630, +1), ("c", 650, -1), ("p", 690, +1), ("p", 675, -1), ("p", 670, -1), ("p", 655, +1)]
    adj_cash = 0.0
    adj_pay = 0.0
    for k, K, q in legs:
        px = float(bs(k, Sa, K, T_rem, iv))
        adj_cash += -q * px - half
        adj_pay += q * payoff(k, ST, K)
    adjusted = base + adj_cash + adj_pay
    # defined-risk alternative: just add long 680C (buy at BS + half spread)
    alt = base - float(bs("c", Sa, 680, T_rem, iv)) - half + payoff("c", ST, 680)
    # iron condor with 620/650 call spread from start (no adjustment), entered at S0 (cond uses same payoff)
    return ST, base, adjusted, alt


def report(name, x, ST):
    c = 100
    print(f"{name:34s} P(profit) {np.mean(x > 0)*100:5.1f}%  mean {x.mean()*c:7.0f}$  median {np.median(x)*c:7.0f}$  "
          f"5%-pct {np.percentile(x, 5)*c:8.0f}$  worst {x.min()*c:8.0f}$  P(loss>1500$) {np.mean(x*c < -1500)*100:4.1f}%")


for vol in (0.36, 0.44):
    ST, base, adj, alt = run(vol, cond=True)
    print(f"\n=== Scenariu: META +10$ in 2 zile (la {S0+10:.0f}), vol realizata {vol:.2f}, 22 zile ramase ===")
    print(f"P(META<575 la expirare) {np.mean(ST<575)*100:.1f}%   P(575-650) {np.mean((ST>=575)&(ST<=650))*100:.1f}%   P(>650) {np.mean(ST>650)*100:.1f}%   P(>680) {np.mean(ST>680)*100:.1f}%")
    report("Fara ajustare (put sp + short call)", base, ST)
    report("Ajustarea ta (630/650 + put condor)", adj, ST)
    report("Doar + long call 680 (definit)", alt, ST)
