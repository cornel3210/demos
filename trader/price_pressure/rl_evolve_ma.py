"""MA-only neuroevolution: 3 agents/generation, best survives, several seeds,
seed chosen on a validation period, final test out of sample (2023+)."""

import sys
import warnings

import numpy as np

from price_pressure import rl_evolve as R
from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
R.LAMBDA = 0.4
GENS = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else 400
SEEDS = int(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2].isdigit() else 5
EPS = 300
VAL_START, TEST_START = "2021-07-01", "2023-01-01"


def ma_features(c):
    # inputs: price vs MA5/20/50/100/200 (fraction) + volatility of recent bars
    f = [c / c.rolling(w).mean() - 1 for w in (5, 20, 50, 100, 200)]
    r = c.pct_change()
    f += [r.rolling(w).std() * 5 for w in (5, 10, 20)]
    return np.stack([x.values for x in f], axis=-1)


def run_seed(seed, price, feat, tr, va):
    rng = np.random.default_rng(seed)
    nf = feat.shape[-1]
    agents = [R.new_agent(rng, nf) for _ in range(3)]
    for g in range(GENS):
        s = 0.05 + 0.15 * (1 - g / GENS)  # anneal mutation size
        P, X = R.make_episodes(price, feat, tr, rng, EPS)
        fit = np.array([R.fitness(*R.play(w, P, X)[:2]) for w in agents])
        best = agents[int(fit.argmax())]
        agents = [best, R.mutate(best, rng, s / 3), R.mutate(best, rng, s)]
    P, X = R.make_episodes(price, feat, va, np.random.default_rng(99), 600)
    return agents[0], R.fitness(*R.play(agents[0], P, X)[:2])


def stats(name, pnl, dd, eq):
    step = np.diff(eq, axis=1)
    sh = (step.mean(1) / (step.std(1) + 1e-9) * np.sqrt(252)).mean()
    print(f"{name:20s} P&L {pnl.mean():6.3f}  med {np.median(pnl):6.3f}  win% {100*(pnl>0).mean():3.0f}  maxDD {dd.mean():5.3f}  P&L/DD {pnl.mean()/dd.mean():5.2f}  Sharpe {sh:5.2f}")


def main():
    data, _ = load()
    c = data["Close"]
    c = c[c.index >= "2018-01-01"].dropna(axis=1, thresh=1500)
    price, feat = c.values, ma_features(c)
    idx = np.arange(len(c) - R.T - 1)
    idx = idx[idx >= 200]
    tr = idx[c.index[idx + R.T] < VAL_START]
    va = idx[(c.index[idx] >= VAL_START) & (c.index[idx + R.T] < TEST_START)]
    te = idx[c.index[idx] >= TEST_START]
    print(f"train {len(tr)}  val {len(va)}  test {len(te)}")
    runs = []
    for s in range(SEEDS):
        w, v = run_seed(s, price, feat, tr, va)
        print(f"seed {s} val fitness {v:.3f}")
        runs.append((v, w))
    best = max(runs, key=lambda r: r[0])[1]
    np.savez("runs/rl_ma_best.npz", w0=best[0], b0=best[1], w1=best[2], b1=best[3])
    P, X = R.make_episodes(price, feat, te, np.random.default_rng(7), 1000)
    print("\nOUT OF SAMPLE 2023+ (unit = 100sh start notional)")
    for i, (v, w) in enumerate(runs):
        stats(f"seed {i}", *R.play(w, P, X))
    bh = (R.CAP / R.LOT) * (P - P[:, :1])
    stats("buy&hold (500 sh)", bh[:, R.T], (np.maximum.accumulate(bh, axis=1) - bh).max(1), bh)
    stats("SELECTED (val)", *R.play(best, P, X))
    pos = np.zeros(len(P))
    mix = sum(np.bincount(R.act(best, X[:, t], pos), minlength=3) for t in range(0, R.T, 10))
    print("action mix pass/buy/sell:", np.round(mix / mix.sum(), 2))


if __name__ == "__main__":
    main()
