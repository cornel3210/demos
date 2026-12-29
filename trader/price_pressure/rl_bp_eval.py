"""Evaluate saved rl_bp checkpoints on validation and test (2023+)."""

import sys
import torch

sys.argv = ["x", "0", "1"]
import numpy as np

from price_pressure import rl_bp as B
from price_pressure import rl_evolve as R
from price_pressure.rl_evolve_ma import TEST_START, VAL_START, ma_features
from price_pressure.rl_long import metrics
from price_pressure.signal_screen import load

data, _ = load()
c = data["Close"]
c = c[c.index >= "2018-01-01"].dropna(axis=1, thresh=1500)
price, feat = c.values, ma_features(c)
idx = np.arange(len(c) - R.T - 1)
idx = idx[idx >= 200]
va = idx[(c.index[idx] >= VAL_START) & (c.index[idx + R.T] < TEST_START)]
te = idx[c.index[idx] >= TEST_START]
Pv, Xv = R.make_episodes(price, feat, va, np.random.default_rng(99), 300)
Pt, Xt = R.make_episodes(price, feat, te, np.random.default_rng(7), 500)
for s in (0, 1):
    m = B.build(feat.shape[-1])
    m.load_state_dict(torch.load(f"runs/rl_bp_s{s}.pt"))
    for name, P, X in (("VAL", Pv, Xv), ("TEST", Pt, Xt)):
        r, d, bd, br = metrics(m, P, X)
        print(f"seed {s} {name} ret {r:.3f} dd {d:.3f} | B&H ret {br:.3f} dd {bd:.3f}")
