"""Deep neuroevolution: MLP with 5 hidden layers x 1000 neurons.
Usage: python -m price_pressure.rl_deep SEED GENS [EPS]
Same protocol as rl_long: target checked on validation, confirmed once on test."""

import sys
import time
import warnings

import numpy as np

from price_pressure import rl_evolve as R
from price_pressure.rl_evolve_ma import TEST_START, VAL_START, ma_features
from price_pressure.rl_long import BASE, TARGET, metrics
from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
R.LAMBDA = 0.4
SEED = int(sys.argv[1])
GENS = int(sys.argv[2])
EPS = int(sys.argv[3]) if len(sys.argv) > 3 else 100
HIDDEN = [1000] * 5
EVAL_EVERY = 25


def new_agent(rng, nf):
    sizes = [nf + 1] + HIDDEN + [3]
    w = []
    for a, b in zip(sizes[:-1], sizes[1:]):
        w += [rng.normal(0, 1, (a, b)).astype(np.float32) / np.sqrt(a), np.zeros(b, np.float32)]
    return w


def act(w, x, pos):
    h = np.concatenate([x * 5, (pos / R.CAP)[:, None]], axis=1).astype(np.float32)
    for i in range(0, len(w) - 2, 2):
        h = np.tanh(h @ w[i] + w[i + 1])
    return (h @ w[-2] + w[-1]).argmax(1)


def mutate(w, rng, s):
    # per-layer noise scaled by fan-in so deep nets are not destroyed
    out = []
    for i in range(0, len(w), 2):
        fan = w[i].shape[0]
        out += [w[i] + (rng.normal(0, s / np.sqrt(fan), w[i].shape)).astype(np.float32), w[i + 1]]
    return out


def save(path, w, g):
    np.savez(path, gen=g, **{f"p{i}": a for i, a in enumerate(w)})


R.act = act  # R.play uses module-level act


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
    Pv, Xv = R.make_episodes(price, feat, va, np.random.default_rng(99), 300)
    Pt, Xt = R.make_episodes(price, feat, te, np.random.default_rng(7), 500)
    rng = np.random.default_rng(SEED)
    agents = [new_agent(rng, feat.shape[-1]) for _ in range(3)]
    best_val, t0 = -9, time.time()
    for g in range(1, GENS + 1):
        s = 0.05 + 0.15 * max(0, 1 - g / GENS)
        P, X = R.make_episodes(price, feat, tr, rng, EPS)
        fit = np.array([R.fitness(*R.play(w, P, X)[:2]) for w in agents])
        best = agents[int(fit.argmax())]
        agents = [best, mutate(best, rng, s / 3), mutate(best, rng, s)]
        if g % EVAL_EVERY == 0:
            r, d, bd, br = metrics(best, Pv, Xv)
            ok = r >= TARGET and d < bd
            print(f"seed {SEED} gen {g} ({time.time()-t0:.0f}s) VAL ret {r:.3f} dd {d:.3f} (B&H ret {br:.3f} dd {bd:.3f}){' PASS' if ok else ''}", flush=True)
            score = r - 0.1 * max(0, d - bd)
            if score > best_val:
                best_val = score
                save(f"runs/rl_deep_s{SEED}.npz", best, g)
            if ok:
                tr_, td, tbd, tbr = metrics(best, Pt, Xt)
                conf = tr_ >= TARGET and td < tbd
                save(f"runs/rl_deep_s{SEED}_pass_g{g}.npz", best, g)
                print(f"seed {SEED} gen {g} TEST ret {tr_:.3f} dd {td:.3f} (B&H ret {tbr:.3f} dd {tbd:.3f}) {'CONFIRMED' if conf else 'not confirmed'}", flush=True)
                if conf:
                    return
    print(f"seed {SEED} finished", flush=True)


if __name__ == "__main__":
    main()
