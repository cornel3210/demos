"""Rule-based risk-reduction overlays on buy&hold (long-only, 0..5 lots), same simulator conventions as rl_evolve:
decision at close t from data up to t, fill at P[t+1], 5 bp cost on turnover. No learning; params are a fixed small grid,
every config is reported on validation and test (no selection on test)."""

import warnings

import numpy as np

from price_pressure import rl_evolve as R
from price_pressure.rl_evolve_ma import TEST_START, VAL_START, ma_features
from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
BASE = R.CAP / R.LOT
MA = {"MA20": 1, "MA50": 2, "MA100": 3, "MA200": 4}


def simulate(P, lots):
    # lots[:, t] = target position decided at close t, filled at P[:, t+1]
    E = len(P)
    pos, cash = np.zeros(E), np.zeros(E)
    eq = np.zeros((E, R.T + 1))
    for t in range(R.T):
        px = P[:, t + 1]
        d = lots[:, t] - pos
        cash -= d * px + np.abs(d) * px * R.COST
        pos = lots[:, t].copy()
        eq[:, t + 1] = cash + pos * px
    return eq


def strategies(X):
    # X: (E, T+1, 8) features: [0..4] price/MA-1 for MA5/20/50/100/200, [5..7] 5*std of returns over 5/10/20 bars
    ann = X[..., 7] / 5 * np.sqrt(252)
    out = {"buy&hold": np.full(X.shape[:2], BASE)}
    for name, j in MA.items():
        out[f"trend {name}"] = np.where(X[..., j] > 0, BASE, 0.0)
    for tv in (0.15, 0.20, 0.30):
        out[f"voltarget {tv:.2f}"] = np.clip(np.round(BASE * tv / np.maximum(ann, 1e-6)), 0, BASE)
    for tv in (0.20, 0.30):
        for name in ("MA100", "MA200"):
            lots = np.clip(np.round(BASE * tv / np.maximum(ann, 1e-6)), 0, BASE)
            out[f"trend {name} + voltarget {tv:.2f}"] = np.where(X[..., MA[name]] > 0, lots, 0.0)
    return out


def run(P, X, label):
    print(f"\n=== {label} ({len(P)} episodes) ===")
    print(f"{'strategy':32s} {'ret':>8s} {'DD':>6s} {'ret/DD':>7s} {'avg exposure':>12s}")
    res = {}
    for name, lots in strategies(X).items():
        lots = lots[:, :R.T]
        if name == "buy&hold":
            eq = BASE * (P - P[:, :1])
        else:
            eq = simulate(P, lots)
        dd = (np.maximum.accumulate(eq, axis=1) - eq).max(1).mean()
        ret = eq[:, -1].mean() / BASE
        res[name] = (ret, dd)
        print(f"{name:32s} {ret*100:7.1f}% {dd:6.2f} {ret/(dd/BASE):7.2f} {lots.mean()/BASE*100:11.0f}%")
    return res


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
    for label, days, seed, n in (("TRAIN", tr, 3, 1000), ("VALIDATION", va, 99, 300), ("TEST", te, 7, 500)):
        P, X = R.make_episodes(price, feat, days, np.random.default_rng(seed), n)
        run(P, X, label)


if __name__ == "__main__":
    main()
