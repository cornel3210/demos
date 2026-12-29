"""Causal daily strategy simulator: fixed-parameter strategies, costs, walk-forward selection.

A position decided at the close of day t earns the return of day t+1. Turnover costs
``COST`` per unit of traded weight. Strategy parameters are standard values chosen up front,
not tuned on this history.
"""

import sys
from pathlib import Path

import numpy as np
import pandas as pd

COST = 0.0005
OOS_START = "2019-01-01"
TARGET_VOL = 0.12
MAX_LEVERAGE = 2.0
CACHE = Path("runs") / "daily_ohlcv.pkl"


def rsi(close, n):
    delta = close.diff()
    up = delta.clip(lower=0).ewm(alpha=1 / n, adjust=False).mean()
    down = (-delta.clip(upper=0)).ewm(alpha=1 / n, adjust=False).mean()
    return 100 - 100 / (1 + up / down)


def latch(entry, exit_):
    state = pd.DataFrame(np.nan, index=entry.index, columns=entry.columns)
    state[entry] = 1.0
    state[exit_ & ~entry] = 0.0
    return state.ffill().fillna(0.0)


def neutral(rank_signal, frac=0.2):
    """Dollar-neutral cross-sectional weights: long top ``frac``, short bottom ``frac``."""
    pct = rank_signal.rank(axis=1, pct=True)
    long, short = (pct > 1 - frac).astype(float), (pct <= frac).astype(float)
    w = long.div(long.sum(axis=1).replace(0, np.nan), axis=0) - short.div(
        short.sum(axis=1).replace(0, np.nan), axis=0
    )
    return w.fillna(0.0) / 2  # gross exposure 1


def weights(c, spy, vix):
    n = c.shape[1]
    ma200 = c.rolling(200).mean()
    mom = c.shift(21) / c.shift(252) - 1
    spy_up = (spy > spy.rolling(200).mean()).reindex(c.index).astype(float)
    vix_pct = vix.rolling(252).rank(pct=True)
    equal = pd.DataFrame(1.0 / n, index=c.index, columns=c.columns)
    ones = lambda s: pd.DataFrame(  # noqa: E731
        np.repeat(s.to_numpy()[:, None], n, axis=1), index=c.index, columns=c.columns
    )
    rsi2 = rsi(c, 2)
    out = {
        "buy_hold_equal": equal,
        "trend_200ma": equal * (c > ma200),
        "tsmom_12_1": equal * (mom > 0),
        "market_timing_spy200": equal * ones(spy_up),
        "fear_buy_vix": equal * ones((vix_pct > 0.85).astype(float)),
        "rsi2_pullback": equal * latch((rsi2 < 10) & (c > ma200), rsi2 > 60) * 3,
        "xs_momentum_LS": neutral(mom),
        "xs_reversal_LS": neutral(-(c / c.shift(5) - 1)),
    }
    out["ensemble"] = (
        out["trend_200ma"]
        + out["rsi2_pullback"] / 3
        + out["xs_momentum_LS"]
        + out["xs_reversal_LS"]
    ) / 4
    return out


def pnl(w, r):
    w = w.shift(1).fillna(0.0)
    gross = (w * r).sum(axis=1)
    turnover = w.diff().abs().sum(axis=1)
    return gross - COST * turnover, turnover


def vol_target(w, net):
    vol = net.ewm(span=30).std().shift(1) * np.sqrt(252)
    scale = (TARGET_VOL / vol).clip(upper=MAX_LEVERAGE).fillna(0.0)
    return w.mul(scale, axis=0)


def stats(p):
    p = p.dropna()
    years = len(p) / 252
    equity = (1 + p).cumprod()
    return {
        "cagr%": 100 * (equity.iloc[-1] ** (1 / years) - 1),
        "vol%": 100 * p.std() * np.sqrt(252),
        "sharpe": p.mean() / p.std() * np.sqrt(252) if p.std() > 0 else np.nan,
        "maxdd%": 100 * (equity / equity.cummax() - 1).min(),
    }


def walk_forward_pick(returns, start_year, lookback_years=3):
    picked = []
    for year in range(start_year, returns.index.year.max() + 1):
        past = returns[
            (returns.index >= f"{year - lookback_years}-01-01") & (returns.index < f"{year}-01-01")
        ]
        best = (past.mean() / past.std()).idxmax()
        picked.append((year, best, returns.loc[str(year), best]))
    series = pd.concat([x[2] for x in picked])
    return series, [(y, b) for y, b, _ in picked]


def main(data_dir="data/sector_universe/daily"):
    raw = pd.read_pickle(CACHE)
    tickers = [p.stem for p in Path(data_dir).glob("*.csv")]
    c = raw["Close"][[t for t in tickers if t in raw["Close"].columns]].dropna(axis=1, thresh=1500)
    c = c.ffill()
    spy, vix = raw["Close"]["SPY"], raw["Close"]["^VIX"].reindex(c.index).ffill()
    r = c.pct_change().fillna(0.0)
    print(
        f"{c.shape[1]} stocks, {c.index[0].date()} to {c.index[-1].date()}, cost {COST * 1e4:.0f} bps/turnover"
    )

    raw_w = weights(c, spy, vix)
    rows, series = [], {}
    for name, w in raw_w.items():
        net, turnover = pnl(w, r)
        scaled_net, _ = pnl(vol_target(w, net), r)
        series[name] = scaled_net
        for label, p in (("raw", net), ("vol12", scaled_net)):
            s = stats(p[p.index >= OOS_START])
            rows.append(
                {
                    "strategy": name,
                    "mode": label,
                    **s,
                    "turnover/yr": 252 * turnover[turnover.index >= OOS_START].mean(),
                }
            )
    table = pd.DataFrame(rows)
    print(f"\nOut-of-sample {OOS_START} onward\n{table.round(2).to_string(index=False)}")

    panel = pd.DataFrame(series)
    chosen, picks = walk_forward_pick(panel[panel.index >= "2016-12-01"], 2020)
    print("\nWalk-forward selection (best trailing 3y Sharpe each January):")
    print(", ".join(f"{y}:{b}" for y, b in picks))
    print({k: round(v, 2) for k, v in stats(chosen).items()})

    print("\nSharpe by year (vol-targeted)")
    yearly = panel.groupby(panel.index.year).apply(lambda g: g.mean() / g.std() * np.sqrt(252))
    print(yearly.loc[2019:].round(2).T.to_string())

    print("\nCorrelation of daily returns to equal-weight buy&hold (vol-targeted, oos):")
    oos = panel[panel.index >= OOS_START]
    print(oos.corr()["buy_hold_equal"].round(2).to_string())


if __name__ == "__main__":
    main(*sys.argv[1:])
