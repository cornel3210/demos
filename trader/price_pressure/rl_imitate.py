"""Imitation of a hindsight-optimal (oracle) policy with small MLP / GRU models.
Usage: python -m price_pressure.rl_imitate KIND WIDTH LAYERS DROPOUT [MAXSTEPS]
  KIND = mlp | gru. Oracle = dynamic programming over all bars (positions -5..5 lots,
  same fills/costs as the simulator). Models see only data up to close t. Early stopping on
  validation return; test (2023+) evaluated once with the best-validation checkpoint."""

import os
import sys
import time
import warnings

import numpy as np
import pandas as pd
import torch
import torch.nn as nn

from price_pressure import rl_evolve as R
from price_pressure.ma_cross_hazard import run_length
from price_pressure.rl_evolve_ma import TEST_START, VAL_START, ma_features
from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
KIND, WIDTH, LAYERS, DROP = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), float(sys.argv[4])
MAXSTEPS = int(sys.argv[5]) if len(sys.argv) > 5 else 6000
QUANT = int(os.environ.get("QUANT", "0"))
NB = int(os.environ.get("NB", "8"))
ONLINE = os.environ.get("ONLINE") == "1"
VOLUME = os.environ.get("VOLUME") == "1"
FEATS = os.environ.get("FEATS", "ma")
PASSES = int(os.environ.get("PASSES", "1"))
STOCKS = int(os.environ.get("STOCKS", "0"))  # >0: train on this many stocks only, one after another
PER_STOCK = int(os.environ.get("PER_STOCK", "300"))
PASS_STEPS = int(os.environ.get("PASS_STEPS", "1000"))
ONLINE_EPOCHS = int(os.environ.get("ONLINE_EPOCHS", "4"))
L = 60  # window of bars seen by the model
NK = 2 * int(R.CAP / R.LOT) + 1
KS = np.arange(NK) - NK // 2
BASE = R.CAP / R.LOT
N_TRAIN = 3000
EVAL_EVERY, PATIENCE = 250, 6


def oracle(P):
    E = len(P)
    V = np.zeros((E, NK))
    acts = np.zeros((E, R.T, NK), dtype=np.int64)
    for t in range(R.T - 1, -1, -1):
        px = P[:, t + 1]
        gain = (P[:, t + 2] - P[:, t + 1]) if t < R.T - 1 else np.zeros(E)
        best = np.full((E, NK), -1e18)
        for a, dk in ((0, 0), (1, 1), (2, -1)):
            for k in range(NK):
                k2 = min(max(k + dk, 0), NK - 1)
                if k2 == k and dk != 0:
                    continue
                val = KS[k2] * gain - abs(KS[k2] - KS[k]) * px * R.COST + V[:, k2] - (a != 0) * 1e-9
                upd = val > best[:, k]
                best[:, k] = np.where(upd, val, best[:, k])
                acts[:, t, k] = np.where(upd, a, acts[:, t, k])
        V = best
    return acts, V[:, NK // 2]


class Net(nn.Module):
    def __init__(self, nf):
        super().__init__()
        self.kind = KIND
        if KIND in ("gru", "lstm"):
            cell = nn.GRU if KIND == "gru" else nn.LSTM
            self.rnn = cell(nf, WIDTH, num_layers=LAYERS, batch_first=True, dropout=DROP if LAYERS > 1 else 0)
            a = WIDTH + 1
            self.head = nn.Sequential(nn.Dropout(DROP), nn.Linear(a, WIDTH), nn.Tanh(), nn.Linear(WIDTH, 3))
        else:
            layers, a = [], nf + 1
            for _ in range(LAYERS):
                layers += [nn.Linear(a, WIDTH), nn.Tanh(), nn.Dropout(DROP)]
                a = WIDTH
            self.head = nn.Sequential(*layers, nn.Linear(a, 3))

    def forward(self, win, pos):
        if self.kind in ("gru", "lstm"):
            h = self.rnn(win)[0][:, -1]
        else:
            h = win[:, -1]
        return self.head(torch.cat([h, pos], 1))


def quantize(X, edges):
    # price vs MA (and volatilities when QUANT=2) -> one-hot over NB train-quantile buckets
    nq = X.shape[-1] if QUANT == 2 else 5
    oh = [np.eye(NB)[np.digitize(X[..., j], edges[j])] / 5 for j in range(nq)]
    return np.concatenate(oh + [X[..., nq:]], axis=-1)


def pad(X):
    # episodes already carry L-1 real history bars in front (see make_episodes_hist)
    return X.astype(np.float32)


def make_episodes_hist(price, feat, days, rng, n, cols=None):
    P, X = [], []
    while len(P) < n:
        t0 = rng.choice(days)
        j = rng.integers(price.shape[1]) if cols is None else rng.choice(cols)
        p = price[t0:t0 + R.T + 1, j]
        x = feat[t0 - (L - 1):t0 + R.T + 1, j]
        if len(p) < R.T + 1 or np.isnan(p).any() or np.isnan(x).any():
            continue
        P.append(p / p[0])
        X.append(x)
    return np.array(P), np.array(X)


def evaluate(model, P, Xp):
    model.eval()
    E = len(P)
    pos, cash = np.zeros(E), np.zeros(E)
    eq = np.zeros((E, R.T + 1))
    with torch.no_grad():
        for t in range(R.T):
            win = torch.tensor(Xp[:, t:t + L] * 5)
            a = model(win, torch.tensor((pos / R.CAP)[:, None], dtype=torch.float32)).argmax(1).numpy()
            d = np.where(a == 1, R.LOT, np.where(a == 2, -R.LOT, 0)).astype(float)
            d = np.clip(pos + d, -R.CAP, R.CAP) - pos
            px = P[:, t + 1]
            cash -= d * px / R.LOT + np.abs(d) * px / R.LOT * R.COST
            pos += d
            eq[:, t + 1] = cash + pos * P[:, t + 1] / R.LOT
    dd = (np.maximum.accumulate(eq, axis=1) - eq).max(1)
    bh = BASE * (P - P[:, :1])
    bdd = (np.maximum.accumulate(bh, axis=1) - bh).max(1)
    model.train()
    return eq[:, R.T].mean() / BASE, dd.mean(), bh[:, R.T].mean() / BASE, bdd.mean()


def main():
    torch.manual_seed(0)
    data, _ = load()
    c = data["Close"]
    c = c[c.index >= "2018-01-01"].dropna(axis=1, thresh=1500)
    price, feat = c.values, ma_features(c)
    if FEATS.startswith("cross"):
        fs = []
        for s, l in ((20, 50), (50, 150)) if FEATS == "cross2" else ((20, 50),):
            ms, ml = c.rolling(s).mean(), c.rolling(l).mean()
            ok = (ms.notna() & ml.notna()).values
            up = (ms > ml).values & ok
            gap = (ms / ml - 1).values
            speed = gap - pd.DataFrame(gap).shift(5).values  # signed gap change over 5 bars
            dur = (run_length(up) - run_length(~up & ok)).astype(float)
            dur[~ok] = np.nan
            fs += [gap, np.where(gap >= 0, -speed, speed), dur]  # gap, closing speed (>0 = closing), signed bars on side
        feat = np.stack(fs, axis=-1)
    if VOLUME:
        v = data["Volume"].reindex(index=c.index, columns=c.columns)
        v = v.where(v > 0)
        vf = [v / v.rolling(20).mean() - 1, v.rolling(5).mean() / v.rolling(50).mean() - 1]
        feat = np.concatenate([feat, np.stack([x.values for x in vf], axis=-1)], axis=-1)
    idx = np.arange(len(c) - R.T - 1)
    idx = idx[idx >= 200 + L - 1]
    tr = idx[c.index[idx + R.T] < VAL_START]
    va = idx[(c.index[idx] >= VAL_START) & (c.index[idx + R.T] < TEST_START)]
    te = idx[c.index[idx] >= TEST_START]
    rng = np.random.default_rng(0)
    if STOCKS:
        full = np.where(c.notna().mean().values > 0.999)[0]
        cols = np.random.default_rng(5).choice(full, STOCKS, replace=False)
        print("STOCKS", list(c.columns[cols]), flush=True)
        parts = [make_episodes_hist(price, feat, tr, rng, PER_STOCK, [j]) for j in cols]
        Ptr, Xtr = np.concatenate([p[0] for p in parts]), np.concatenate([p[1] for p in parts])
        Pv, Xv = make_episodes_hist(price, feat, va, np.random.default_rng(99), 300, cols)
        Pt, Xt = make_episodes_hist(price, feat, te, np.random.default_rng(7), 500, cols)
    else:
        Ptr, Xtr = make_episodes_hist(price, feat, tr, rng, N_TRAIN)
        Pv, Xv = make_episodes_hist(price, feat, va, np.random.default_rng(99), 300)
        Pt, Xt = make_episodes_hist(price, feat, te, np.random.default_rng(7), 500)
    if QUANT:
        edges = [np.quantile(Xtr[..., j], np.linspace(0, 1, NB + 1)[1:-1]) for j in range(Xtr.shape[-1] if QUANT == 2 else 5)]
        Xtr, Xv, Xt = (quantize(X, edges) for X in (Xtr, Xv, Xt))
        feat = Xtr
    elif FEATS.startswith("cross"):
        nf = Xtr.shape[-1]
        mu, sd = Xtr.reshape(-1, nf).mean(0), Xtr.reshape(-1, nf).std(0)
        Xtr, Xv, Xt = ((X - mu) / sd / 5 for X in (Xtr, Xv, Xt))  # the model multiplies inputs by 5
        feat = Xtr
    cache = f"runs/oracle_train_labels_h{'_vol' if VOLUME else ''}{'_' + FEATS if FEATS != 'ma' else ''}.npy"
    if os.path.exists(cache) and not STOCKS:
        A = np.load(cache)
    else:
        A, _ = oracle(Ptr)
        if not STOCKS:
            np.save(cache, A)
    ov = oracle(Pv)[1].mean() / BASE
    ot = oracle(Pt)[1].mean() / BASE
    Xtr_p, Xv_p, Xt_p = pad(Xtr), pad(Xv), pad(Xt)
    model = Net(feat.shape[-1])
    nparams = sum(p.numel() for p in model.parameters())
    print(f"CONFIG {KIND} width {WIDTH} layers {LAYERS} dropout {DROP}  params {nparams}  oracle ret val {ov:.2f} test {ot:.2f}", flush=True)
    opt = torch.optim.Adam(model.parameters(), lr=1e-3, weight_decay=1e-4)
    lossf = nn.CrossEntropyLoss()
    ar = np.arange(L)
    best, bad, t0, ck = -9, 0, time.time(), f"runs/imitate_{KIND}_{WIDTH}x{LAYERS}{'_q' + str(QUANT) if QUANT else ''}{'_online' if ONLINE else ''}{'_vol' if VOLUME else ''}{'_' + FEATS if FEATS != 'ma' else ''}{'_s' + str(STOCKS) if STOCKS else ''}.pt"
    if ONLINE:
        # one weight update per (stock, bar): walk each episode in time order, learn from the oracle label
        # for the agent's own current position, then act (eps-greedy) so the position evolves
        steps = 0
        order = np.concatenate([rng.permutation(N_TRAIN) for _ in range(ONLINE_EPOCHS)])
        for ep, e in enumerate(order, 1):
            k = NK // 2
            for t in range(R.T):
                win = torch.tensor(Xtr_p[e:e + 1, t:t + L] * 5)
                pos = torch.tensor([[KS[k] / BASE]], dtype=torch.float32)
                out = model(win, pos)
                loss = lossf(out, torch.tensor([A[e, t, k]]))
                opt.zero_grad()
                loss.backward()
                opt.step()
                a = int(rng.integers(0, 3)) if rng.random() < 0.1 else int(out.argmax())
                k = int(np.clip(k + (1 if a == 1 else -1 if a == 2 else 0), 0, NK - 1))
                steps += 1
            if ep % 100 == 0:
                r, d, br, bd = evaluate(model, Pv, Xv_p)
                print(f"episode {ep} updates {steps} ({time.time()-t0:.0f}s) loss {loss.item():.3f} VAL ret {r:.3f} dd {d:.3f} (B&H ret {br:.3f} dd {bd:.3f})", flush=True)
                if r > best:
                    best = r
                    torch.save(model.state_dict(), ck)
        if best == -9:
            torch.save(model.state_dict(), ck)
    if STOCKS:
        # one stock at a time: PASSES rounds on that stock's episodes only, then the next stock; no re-init
        for si in range(STOCKS):
            lo = si * PER_STOCK
            for ps in range(1, PASSES + 1):
                for s in range(1, PASS_STEPS + 1):
                    e = rng.integers(lo, lo + PER_STOCK, 512)
                    t, k = rng.integers(0, R.T, 512), rng.integers(0, NK, 512)
                    win = torch.tensor(Xtr_p[e[:, None], t[:, None] + ar] * 5)
                    pos = torch.tensor((KS[k] / BASE)[:, None], dtype=torch.float32)
                    loss = lossf(model(win, pos), torch.tensor(A[e, t, k]))
                    opt.zero_grad()
                    loss.backward()
                    opt.step()
                r, d, br, bd = evaluate(model, Pv, Xv_p)
                print(f"stock {si + 1}/{STOCKS} pass {ps} ({time.time()-t0:.0f}s) loss {loss.item():.3f} VAL ret {r:.3f} dd {d:.3f} (B&H ret {br:.3f} dd {bd:.3f})", flush=True)
                if r > best:
                    best = r
                    torch.save(model.state_dict(), ck)
    # PASSES rounds over the training set; weights and optimizer persist, early-stop patience restarts each round
    for ps in range(1, (0 if ONLINE or STOCKS else PASSES) + 1):
        bad = 0
        for s in range(1, MAXSTEPS + 1):
            e, t, k = rng.integers(0, N_TRAIN, 512), rng.integers(0, R.T, 512), rng.integers(0, NK, 512)
            win = torch.tensor(Xtr_p[e[:, None], t[:, None] + ar] * 5)
            pos = torch.tensor((KS[k] / BASE)[:, None], dtype=torch.float32)
            loss = lossf(model(win, pos), torch.tensor(A[e, t, k]))
            opt.zero_grad()
            loss.backward()
            opt.step()
            if s % EVAL_EVERY == 0:
                r, d, br, bd = evaluate(model, Pv, Xv_p)
                print(f"pass {ps} step {s} ({time.time()-t0:.0f}s) loss {loss.item():.3f} VAL ret {r:.3f} dd {d:.3f} (B&H ret {br:.3f} dd {bd:.3f})", flush=True)
                if r > best:
                    best, bad = r, 0
                    torch.save(model.state_dict(), ck)
                else:
                    bad += 1
                    if bad >= PATIENCE:
                        break
    model.load_state_dict(torch.load(ck))
    r, d, br, bd = evaluate(model, Pt, Xt_p)
    print(f"RESULT {KIND} {WIDTH}x{LAYERS} do{DROP} params {nparams}: best VAL ret {best:.3f} | TEST ret {r:.3f} dd {d:.3f} | B&H test ret {br:.3f} dd {bd:.3f} | oracle test ret {ot:.2f}", flush=True)


if __name__ == "__main__":
    main()
