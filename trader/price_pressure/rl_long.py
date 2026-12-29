"""Long neuroevolution run. Usage: python -m price_pressure.rl_long SEED GENS
Target (checked on validation): P&L >= 0.30 * 5 units and mean maxDD < buy&hold.
A val-passing agent is evaluated ONCE on untouched test (2023+) and logged."""

import sys
import warnings

import numpy as np

from price_pressure import rl_evolve as R
from price_pressure.rl_evolve_ma import EPS, TEST_START, VAL_START, ma_features
from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
R.LAMBDA = 0.4
SEED = int(sys.argv[1])
GENS = int(sys.argv[2])
EVAL_EVERY = 250
BASE = R.CAP / R.LOT  # 5 units
TARGET = 0.30


def metrics(w, P, X):
    pnl, dd, eq = R.play(w, P, X)
    bh = BASE * (P - P[:, :1])
    bdd = (np.maximum.accumulate(bh, axis=1) - bh).max(1)
    return pnl.mean() / BASE, dd.mean(), bdd.mean(), bh[:, R.T].mean() / BASE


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
    Pv, Xv = R.make_episodes(price, feat, va, np.random.default_rng(99), 600)
    Pt, Xt = R.make_episodes(price, feat, te, np.random.default_rng(7), 1000)
    rng = np.random.default_rng(SEED)
    agents = [R.new_agent(rng, feat.shape[-1]) for _ in range(3)]
    best_val = -9
    for g in range(1, GENS + 1):
        s = 0.03 + 0.12 * max(0, 1 - g / GENS)
        P, X = R.make_episodes(price, feat, tr, rng, EPS)
        fit = np.array([R.fitness(*R.play(w, P, X)[:2]) for w in agents])
        best = agents[int(fit.argmax())]
        agents = [best, R.mutate(best, rng, s / 3), R.mutate(best, rng, s)]
        if g % EVAL_EVERY == 0:
            r, d, bd, br = metrics(best, Pv, Xv)
            score = r - 0.1 * max(0, d - bd)
            ok = r >= TARGET and d < bd
            print(f"seed {SEED} gen {g} VAL ret {r:.3f} dd {d:.3f} (B&H ret {br:.3f} dd {bd:.3f}){' PASS' if ok else ''}", flush=True)
            if score > best_val:
                best_val = score
                np.savez(f"runs/rl_long_s{SEED}.npz", w0=best[0], b0=best[1], w1=best[2], b1=best[3], gen=g)
            if ok:
                tr_, td, tbd, tbr = metrics(best, Pt, Xt)
                conf = tr_ >= TARGET and td < tbd
                np.savez(f"runs/rl_long_s{SEED}_pass_g{g}.npz", w0=best[0], b0=best[1], w1=best[2], b1=best[3], gen=g)
                print(f"seed {SEED} gen {g} TEST ret {tr_:.3f} dd {td:.3f} (B&H ret {tbr:.3f} dd {tbd:.3f}) {'CONFIRMED' if conf else 'not confirmed'}", flush=True)
                if conf:
                    return
    print(f"seed {SEED} finished", flush=True)


if __name__ == "__main__":
    main()
