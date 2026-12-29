"""Walk-forward strategy optimiser: pool of rule families, vol targeting, yearly causal selection.

Every number reported out-of-sample comes from a choice made with data before that year. The
pool covers momentum selection, trend filters, inverse-vol weighting, a market gate and a
cross-sectional ML ranker. Costs: trading per unit of turnover, financing on leverage above 1x.
Cash earns nothing, which understates a real cash yield.
"""

import itertools
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor

COST = 0.0005
FINANCING = 0.05
CAP = 2.0
CACHE = Path("runs") / "daily_ohlcv.pkl"
OOS_FIRST_YEAR = 2020
TARGETS = (0.10, 0.15, 0.20, 0.30)
SELECT_TARGET = 0.15


def rsi(close, n=14):
    delta = close.diff()
    up = delta.clip(lower=0).ewm(alpha=1 / n, adjust=False).mean()
    down = (-delta.clip(upper=0)).ewm(alpha=1 / n, adjust=False).mean()
    return 100 - 100 / (1 + up / down)


def ml_scores(c, spy, first_year=2018, horizon=5):
    r = c.pct_change()
    sigma = r.ewm(span=30).std()
    ranks = lambda f: f.rank(axis=1, pct=True)
    feats = {
        "m5": c / c.shift(5) - 1,
        "m21": c / c.shift(21) - 1,
        "m63": c.shift(5) / c.shift(63) - 1,
        "m126": c.shift(5) / c.shift(126) - 1,
        "m252": c.shift(21) / c.shift(252) - 1,
        "vol20": r.rolling(20).std(),
        "dist200": c / c.rolling(200).mean() - 1,
        "rsi14": rsi(c),
        "rel63": (c / c.shift(63)).sub(spy / spy.shift(63), axis=0),
        "volratio": sigma / sigma.rolling(120).mean(),
    }
    forward = c.shift(-horizon) / c - 1
    target = ranks(forward.sub(forward.mean(axis=1), axis=0))
    table = pd.DataFrame({k: ranks(v).stack(future_stack=True) for k, v in feats.items()})
    table["y"] = target.stack(future_stack=True)
    dates = table.index.get_level_values(0)
    scores = pd.DataFrame(np.nan, index=c.index, columns=c.columns)
    for year in range(first_year, c.index.year.max() + 1):
        train = table[dates < pd.Timestamp(f"{year}-01-01") - pd.Timedelta(days=14)].dropna()
        test = table[(dates >= f"{year}-01-01") & (dates < f"{year + 1}-01-01")].drop(columns="y")
        if len(train) < 5000 or test.empty:
            continue
        model = HistGradientBoostingRegressor(
            max_depth=3, learning_rate=0.05, max_iter=120, l2_regularization=10.0, random_state=0
        )
        model.fit(train.drop(columns="y"), train["y"])
        pred = pd.Series(model.predict(test.fillna(0.5)), index=test.index).unstack()
        scores.loc[pred.index, pred.columns] = pred
    return scores


def pnl(w, r):
    w = w.shift(1).fillna(0.0)
    gross = (w * r).sum(axis=1)
    cost = COST * w.diff().abs().sum(axis=1)
    financing = (w.sum(axis=1) - 1).clip(lower=0) * FINANCING / 252
    return gross, gross - cost - financing


def stats(p):
    p = p.dropna()
    years = len(p) / 252
    equity = (1 + p).cumprod()
    return {
        "cagr%": 100 * (equity.iloc[-1] ** (1 / years) - 1),
        "vol%": 100 * p.std() * np.sqrt(252),
        "sharpe": p.mean() / p.std() * np.sqrt(252),
        "maxdd%": 100 * (equity / equity.cummax() - 1).min(),
        "total_x": equity.iloc[-1],
    }


def main(data_dir="data/sector_universe/daily"):
    raw = pd.read_pickle(CACHE)
    tickers = [
        t for t in (p.stem for p in Path(data_dir).glob("*.csv")) if t in raw["Close"].columns
    ]
    c = raw["Close"][tickers].dropna(axis=1, thresh=1500).ffill()
    spy = raw["Close"]["SPY"].reindex(c.index).ffill()
    r = c.pct_change().fillna(0.0)
    sigma = r.ewm(span=30).std().shift(1)
    n = c.shape[1]
    week_end = c.index.to_series().groupby(c.index.to_period("W")).transform("max") == c.index
    spy_up = (spy > spy.rolling(200).mean()).astype(float)
    scores = ml_scores(c, spy)
    ml_rank = scores.rank(axis=1, pct=True)
    print(f"{n} stocks, {c.index[0].date()} to {c.index[-1].date()}")

    def weights(selection, trend_window, weighting, gate):
        if selection == "all":
            mask, base = pd.DataFrame(True, index=c.index, columns=c.columns), 1.0 / n
        elif selection[0] == "mom":
            _, lookback, k = selection
            rank = (c.shift(5) / c.shift(lookback) - 1).rank(axis=1, ascending=False)
            mask, base = rank <= k, 1.0 / k
        else:
            _, frac = selection
            mask, base = ml_rank >= 1 - frac, 1.0 / (frac * n)
        if trend_window:
            mask = mask & (c > c.rolling(trend_window).mean())
        w = mask.astype(float) * base
        if weighting == "ivol":
            w = w * (sigma.median(axis=1).to_numpy()[:, None] / sigma).clip(0.3, 3)
            w = w.div(w.sum(axis=1).clip(lower=1.0), axis=0)
        if gate:
            w = w.mul(spy_up, axis=0)
        return w.fillna(0.0).where(week_end).ffill().fillna(0.0)

    selections = (
        ["all"] + [("mom", lb, k) for lb in (60, 120, 252) for k in (10, 20)] + [("ml", 0.2)]
    )
    results, base_weights = {}, {}
    for sel, tw, wt, gate in itertools.product(
        selections, (0, 100, 200), ("equal", "ivol"), (False, True)
    ):
        if sel == "all" and tw == 0 and wt == "ivol" and False:
            continue
        name = f"{sel}|trend{tw}|{wt}|gate{int(gate)}"
        w = weights(sel, tw, wt, gate)
        base_weights[name] = w
        gross, _ = pnl(w, r)
        vol = gross.ewm(span=40).std().shift(1) * np.sqrt(252)
        for target in TARGETS:
            scale = (target / vol).clip(0, CAP).where(week_end).ffill().fillna(0.0)
            _, net = pnl(w.mul(scale, axis=0), r)
            results[(name, target)] = net
    returns = pd.DataFrame(results)
    print(f"candidates: {returns.columns.get_level_values(0).nunique()}")

    picks = {}
    chosen = {t: [] for t in TARGETS}
    for year in range(OOS_FIRST_YEAR, c.index.year.max() + 1):
        past = returns.xs(SELECT_TARGET, axis=1, level=1)
        past = past[(past.index >= f"{year - 3}-01-01") & (past.index < f"{year}-01-01")]
        past = past[past.index >= "2018-01-01"]
        sharpe = past.mean() / past.std()
        best = sharpe.idxmax()
        picks[year] = (best, sharpe[best])
        for t in TARGETS:
            chosen[t].append(returns[(best, t)].loc[str(year)])
    walk = {t: pd.concat(v) for t, v in chosen.items()}

    oos_start = f"{OOS_FIRST_YEAR}-01-01"
    bench = {
        "SPY buy&hold": spy.pct_change().loc[oos_start:],
        "equal-weight stocks buy&hold": r.mean(axis=1).loc[oos_start:],
    }
    rows = [{"strategy": k, **stats(v)} for k, v in bench.items()]
    rows += [
        {"strategy": f"walk-forward pick, target vol {int(100 * t)}%", **stats(v)}
        for t, v in walk.items()
    ]
    print(f"\nOut-of-sample {OOS_FIRST_YEAR}+ (each year's rule chosen with prior data only)")
    print(pd.DataFrame(rows).round(2).to_string(index=False))

    print("\nChosen rule each year (trailing-3y Sharpe):")
    for year, (name, sh) in picks.items():
        print(f"  {year}: {name}  (past Sharpe {sh:.2f})")

    print("\nYearly return % (target vol 20%) vs equal-weight buy&hold")
    table = pd.DataFrame(
        {"walk-forward 20%": walk[0.20], "equal-weight": bench["equal-weight stocks buy&hold"]}
    )
    print(
        (100 * table.groupby(table.index.year).apply(lambda g: (1 + g).prod() - 1))
        .round(1)
        .T.to_string()
    )

    # how much of the pool is better than buy&hold out-of-sample, for context on selection luck
    oos = returns.xs(SELECT_TARGET, axis=1, level=1).loc[oos_start:]
    sharpes = oos.mean() / oos.std() * np.sqrt(252)
    bh = bench["equal-weight stocks buy&hold"]
    print(
        f"\npool OOS Sharpe at 15% target: median {sharpes.median():.2f}, best {sharpes.max():.2f} "
        f"({sharpes.idxmax()}), worst {sharpes.min():.2f}; buy&hold {bh.mean() / bh.std() * np.sqrt(252):.2f}"
    )
    ml_only = sharpes[[i for i in sharpes.index if i.startswith("('ml'")]]
    print(f"ML-ranker configs OOS Sharpe: median {ml_only.median():.2f}, max {ml_only.max():.2f}")


if __name__ == "__main__":
    main(*sys.argv[1:])
