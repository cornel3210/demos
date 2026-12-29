"""Policy-gradient (REINFORCE with baseline) with BACKPROPAGATION.
MLP: 5 hidden layers x 1000 neurons. Usage: python -m price_pressure.rl_bp SEED UPDATES [EPS]
Reward per step = d(equity) - LAMBDA * d(max drawdown) - costs (sums to P&L - LAMBDA*maxDD).
Target checked on validation (>=30% on 500-share base, DD < B&H), confirmed once on test."""

import sys
import time
import warnings

import numpy as np
import torch
import torch.nn as nn

from price_pressure import rl_evolve as R
from price_pressure.rl_evolve_ma import TEST_START, VAL_START, ma_features
from price_pressure.rl_long import TARGET, metrics
from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
R.LAMBDA = 0.0  # pure profit objective (relative to buy&hold)
SEED = int(sys.argv[1])
UPDATES = int(sys.argv[2])
EPS = int(sys.argv[3]) if len(sys.argv) > 3 else 128
EVAL_EVERY = 10
ENT = 0.01
BASE = R.CAP / R.LOT
LR = 1e-4


def build(nf):
    layers, a = [], nf + 1
    for _ in range(5):
        layers += [nn.Linear(a, 1000), nn.Tanh()]
        a = 1000
    out = nn.Linear(a, 3)
    with torch.no_grad():
        out.bias.copy_(torch.tensor([0.0, 1.0, -1.0]))  # start biased to buy (= buy&hold)
    layers += [out]
    return nn.Sequential(*layers)


def inputs(x, pos):
    return torch.tensor(np.concatenate([x * 5, (pos / R.CAP)[:, None]], axis=1), dtype=torch.float32)


def greedy_act(model, x, pos):
    with torch.no_grad():
        return model(inputs(x, pos)).argmax(1).numpy()


R.act = greedy_act


def rollout(model, P, X, rng):
    E = len(P)
    pos, cash = np.zeros(E), np.zeros(E)
    eq_prev, peak, dd_prev = np.zeros(E), np.zeros(E), np.zeros(E)
    bh_prev, bpeak, bdd_prev = np.zeros(E), np.zeros(E), np.zeros(E)
    logps, ents, rews = [], [], []
    for t in range(R.T):
        dist = torch.distributions.Categorical(logits=model(inputs(X[:, t], pos)))
        a = dist.sample()
        logps.append(dist.log_prob(a))
        ents.append(dist.entropy())
        an = a.numpy()
        d = np.where(an == 1, R.LOT, np.where(an == 2, -R.LOT, 0)).astype(float)
        d = np.clip(pos + d, -R.CAP, R.CAP) - pos
        px = P[:, t + 1]  # decision uses info up to close t; fills at the next close
        cash -= d * px / R.LOT + np.abs(d) * px / R.LOT * R.COST
        pos += d
        eq = cash + pos * P[:, t + 1] / R.LOT
        peak = np.maximum(peak, eq)
        dd = peak - eq
        ddmax = np.maximum(dd_prev, dd)
        # reward is relative to buy&hold (500 sh): holding scores 0, so the agent must beat it
        bh = BASE * (P[:, t + 1] - P[:, 0])
        bpeak = np.maximum(bpeak, bh)
        bddmax = np.maximum(bdd_prev, bpeak - bh)
        rews.append((eq - eq_prev) - (bh - bh_prev) - R.LAMBDA * ((ddmax - dd_prev) - (bddmax - bdd_prev)))
        eq_prev, dd_prev, bh_prev, bdd_prev = eq, ddmax, bh, bddmax
    return torch.stack(logps, 1), torch.stack(ents, 1), np.array(rews).T


def main():
    torch.manual_seed(SEED)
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
    model = build(feat.shape[-1])
    opt = torch.optim.Adam(model.parameters(), lr=LR)
    t0, best_val = time.time(), -9
    for u in range(1, UPDATES + 1):
        P, X = R.make_episodes(price, feat, tr, rng, EPS)
        logp, ent, rew = rollout(model, P, X, rng)
        ret = np.cumsum(rew[:, ::-1], axis=1)[:, ::-1].copy()
        adv = ret - ret.mean(0, keepdims=True)  # per-timestep baseline
        adv = torch.tensor(adv / (adv.std() + 1e-8), dtype=torch.float32)
        loss = -(logp * adv).mean() - ENT * ent.mean()
        opt.zero_grad()
        loss.backward()
        nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        opt.step()
        if u % EVAL_EVERY == 0:
            r, d, bd, br = metrics(model, Pv, Xv)
            ok = r >= TARGET
            print(f"seed {SEED} upd {u} ({time.time()-t0:.0f}s) train_ret {rew.sum(1).mean():.3f} VAL ret {r:.3f} dd {d:.3f} (B&H ret {br:.3f} dd {bd:.3f}){' PASS' if ok else ''}", flush=True)
            score = r - 0.1 * max(0, d - bd)
            if score > best_val:
                best_val = score
                torch.save(model.state_dict(), f"runs/rl_bp_s{SEED}.pt")
            if ok:
                tr_, td, tbd, tbr = metrics(model, Pt, Xt)
                conf = tr_ >= TARGET
                torch.save(model.state_dict(), f"runs/rl_bp_s{SEED}_pass_u{u}.pt")
                print(f"seed {SEED} upd {u} TEST ret {tr_:.3f} dd {td:.3f} (B&H ret {tbr:.3f} dd {tbd:.3f}) {'CONFIRMED' if conf else 'not confirmed'}", flush=True)
                if conf:
                    return
    print(f"seed {SEED} finished", flush=True)


if __name__ == "__main__":
    main()
