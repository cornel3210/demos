"""Neuroevolution of 3 trading agents (buy 100 / sell 100 / pass).

Each generation the 3 agents play the same random 1-year episodes on train
stocks/dates (before SPLIT). Fitness = net P&L. The best survives unchanged,
the other two slots are mutants of it. Best-of-generation is finally tested
out of sample (after SPLIT) vs buy&hold and random.
"""

import sys
import warnings

import numpy as np

from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
SPLIT = "2023-01-01"
T = 250
LOT = 100
CAP = 500  # max |position| in shares
COST = 0.0005  # per traded notional
H = 16
GENS = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else 80
EPS = 150
LAMBDA = 0.4
SAVE = "runs/rl_best.npz"


def save(w, gen):
    np.savez(SAVE, w0=w[0], b0=w[1], w1=w[2], b1=w[3], gen=gen)


def load_agent():
    z = np.load(SAVE)
    return [z["w0"], z["b0"], z["w1"], z["b1"]], int(z["gen"])


def features(c):
    f = [(c / c.rolling(w).mean() - 1) for w in (20, 50, 100, 200)]
    r = c.pct_change()
    f += [r, c.pct_change(5), r.rolling(20).std()]
    return np.stack([x.values for x in f], axis=-1)  # days x tickers x F


def make_episodes(price, feat, days, rng, n):
    P, X = [], []
    while len(P) < n:
        t0 = rng.choice(days)
        j = rng.integers(price.shape[1])
        p = price[t0:t0 + T + 1, j]
        x = feat[t0:t0 + T + 1, j]
        if len(p) < T + 1 or np.isnan(p).any() or np.isnan(x).any():
            continue
        P.append(p / p[0])  # start price = 1 -> 100 shares notional = LOT
        X.append(x)
    return np.array(P), np.array(X)


def new_agent(rng, nf):
    return [rng.normal(0, 0.5, (nf + 1, H)), np.zeros(H), rng.normal(0, 0.5, (H, 3)), np.zeros(3)]


def act(w, x, pos):
    z = np.concatenate([x * 5, (pos / CAP)[:, None]], axis=1)
    h = np.tanh(z @ w[0] + w[1])
    return (h @ w[2] + w[3]).argmax(1)  # 0 pass, 1 buy, 2 sell


def play(w, P, X, rng=None):
    """Returns (final P&L, max drawdown of equity, per-step equity) per episode."""
    E = len(P)
    pos = np.zeros(E)
    cash = np.zeros(E)
    eq = np.zeros((E, T + 1))
    for t in range(T):
        a = rng.integers(0, 3, E) if rng is not None else act(w, X[:, t], pos)
        d = np.where(a == 1, LOT, np.where(a == 2, -LOT, 0)).astype(float)
        d = np.clip(pos + d, -CAP, CAP) - pos
        px = P[:, t + 1]  # decision uses info up to close t; fills at the next close
        cash -= d * px / LOT + np.abs(d) * px / LOT * COST
        pos += d
        eq[:, t + 1] = cash + pos * P[:, t + 1] / LOT
    dd = (np.maximum.accumulate(eq, axis=1) - eq).max(1)
    return eq[:, T], dd, eq


def fitness(pnl, dd):
    # reward profit, penalise drawdown (profit/risk)
    return pnl.mean() - LAMBDA * dd.mean()


def mutate(w, rng, s):
    return [x + rng.normal(0, s, x.shape) for x in w]


def main():
    data, _ = load()
    c = data["Close"]
    c = c[c.index >= "2018-01-01"].dropna(axis=1, thresh=1500)
    price, feat = c.values, features(c)
    idx = np.arange(len(c) - T - 1)
    tr = idx[(c.index[idx + T] < SPLIT) & (idx >= 200)]
    te = idx[(c.index[idx] >= SPLIT) & (idx >= 200)]
    rng = np.random.default_rng(0)
    nf = feat.shape[-1]
    agents = [new_agent(rng, nf) for _ in range(3)]
    g0 = 0
    if "resume" in sys.argv:
        best, g0 = load_agent()
        agents = [best, mutate(best, rng, 0.05), mutate(best, rng, 0.2)]
    print(f"stocks {c.shape[1]}  train starts {len(tr)}  test starts {len(te)}")
    for g in range(g0, g0 + GENS):
        P, X = make_episodes(price, feat, tr, rng, EPS)
        fit = []
        for w in agents:
            pnl, dd, _ = play(w, P, X)
            fit.append(fitness(pnl, dd))
        fit = np.array(fit)
        b = int(fit.argmax())
        if g % 10 == 0 or g == g0 + GENS - 1:
            print(f"gen {g:3d} fitness {np.round(fit, 3)} best={b}")
        best = agents[b]
        save(best, g + 1)
        agents = [best, mutate(best, rng, 0.05), mutate(best, rng, 0.2)]
    best, _ = load_agent()
    P, X = make_episodes(price, feat, te, rng, 800)
    bh_eq = (CAP / LOT) * (P - P[:, :1])
    bh_dd = (np.maximum.accumulate(bh_eq, axis=1) - bh_eq).max(1)
    res = {
        "best agent": play(best, P, X)[:2] + (play(best, P, X)[2],),
        "buy&hold (500 sh)": (bh_eq[:, T], bh_dd, bh_eq),
        "random agent": play(None, P, X, rng),
    }
    print("\nOUT OF SAMPLE 2023+ (unit = 100sh start notional)")
    for k, (pnl, dd, eq) in res.items():
        step = np.diff(eq, axis=1)
        sh = (step.mean(1) / (step.std(1) + 1e-9) * np.sqrt(252)).mean()
        print(f"{k:18s} P&L {pnl.mean():6.3f}  med {np.median(pnl):6.3f}  win% {100*(pnl>0).mean():3.0f}  maxDD {dd.mean():5.3f}  P&L/DD {pnl.mean()/dd.mean():5.2f}  Sharpe {sh:5.2f}")
    pos = np.zeros(len(P))
    mix = np.zeros(3)
    for t in range(0, T, 10):
        mix += np.bincount(act(best, X[:, t], pos), minlength=3)
    print("action mix pass/buy/sell (flat pos):", np.round(mix / mix.sum(), 2))


if __name__ == "__main__":
    main()
