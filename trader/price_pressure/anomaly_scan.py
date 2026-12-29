"""Scan for tradable anomalies with fixed rules, costs and half-sample consistency.

Capital is split equally across the universe; a signal of +/-1 on a stock allocates 1/N to it.
Daily rules use open/close from the cached OHLCV; session rules use hourly bars.
"""

import sys
from pathlib import Path

import numpy as np
import pandas as pd

COST = 0.0005  # per side, per unit of traded notional
CACHE = Path("runs") / "daily_ohlcv.pkl"


def report(name, signal, gross_ret, legs):
    """signal in {-1,0,1} known before entry; gross_ret is the held-period return per stock."""
    n = signal.shape[1]
    traded = signal.abs()
    pnl = (signal * gross_ret).sum(axis=1) / n - legs * COST * traded.sum(axis=1) / n
    gross = (signal * gross_ret).sum(axis=1) / n
    per_trade = (signal * gross_ret).stack()
    per_trade = per_trade[signal.stack() != 0]
    half = len(pnl) // 2
    t_stat = (
        per_trade.mean() / per_trade.std() * np.sqrt(len(per_trade))
        if len(per_trade) > 2
        else np.nan
    )
    years = len(pnl) / 252
    sharpe = lambda p: p.mean() / p.std() * np.sqrt(252) if p.std() > 0 else np.nan
    return {
        "rule": name,
        "trades": len(per_trade),
        "gross_bps/trade": 1e4 * per_trade.mean(),
        "t": t_stat,
        "net_sharpe": sharpe(pnl),
        "sharpe_h1": sharpe(pnl.iloc[:half]),
        "sharpe_h2": sharpe(pnl.iloc[half:]),
        "net_cagr%": 100 * ((1 + pnl).prod() ** (1 / years) - 1),
        "gross_cagr%": 100 * ((1 + gross).prod() ** (1 / years) - 1),
    }


def daily_rules(raw, tickers):
    o, c = raw["Open"][tickers], raw["Close"][tickers]
    valid = c.notna() & o.notna()
    r = c.pct_change()
    sigma = r.ewm(span=30).std().shift(1)
    overnight = o / c.shift() - 1
    intraday = c / o - 1
    gap_z = overnight / sigma
    one = valid.astype(float)
    rows = []
    rows.append(report("overnight long (close->open)", one, overnight.fillna(0), 2))
    rows.append(report("intraday long (open->close)", one, intraday.fillna(0), 2))
    for z in (1.0, 2.0):
        down = ((gap_z <= -z) & valid).astype(float)
        up = ((gap_z >= z) & valid).astype(float)
        rows.append(report(f"gap-down {z:.0f}σ: buy open, sell close", down, intraday.fillna(0), 2))
        rows.append(report(f"gap-up {z:.0f}σ: short open, cover close", -up, intraday.fillna(0), 2))
        rows.append(
            report(f"gap-up {z:.0f}σ: buy open (go), sell close", up, intraday.fillna(0), 2)
        )
        rows.append(
            report(f"gap-down {z:.0f}σ: short open (go), cover close", -down, intraday.fillna(0), 2)
        )
        rows.append(
            report(
                f"gap-down {z:.0f}σ: buy open, hold to next close",
                down,
                (c / o.shift(0) - 1).shift(-1).fillna(0) + intraday.fillna(0) * 0,
                2,
            )
        )
    idx = c.index
    month = idx.to_period("M")
    pos = pd.Series(range(len(idx)), index=idx).groupby(month).cumcount()
    size = pd.Series(1, index=idx).groupby(month).transform("size")
    tom = ((pos >= size - 1) | (pos < 3)).astype(float)
    sig = one.mul(tom.shift(1).fillna(0), axis=0)  # position decided before the day starts
    rows.append(report("turn-of-month (last day + first 3)", sig, r.fillna(0), 0.1))
    weekday = pd.Series(idx.dayofweek, index=idx)
    for d, label in ((0, "Mon"), (4, "Fri")):
        sig = one.mul((weekday == d).astype(float), axis=0)
        rows.append(report(f"{label} close-to-close long", sig, r.fillna(0), 2))
    return rows


def session_rules(data_dir):
    frames = {}
    for path in sorted(Path(data_dir).glob("*.csv")):
        df = pd.read_csv(path, parse_dates=["timestamp"])
        ts = df["timestamp"].dt.tz_convert("America/New_York")
        df = df.assign(
            date=ts.dt.normalize().dt.tz_localize(None), k=ts.groupby(ts.dt.normalize()).cumcount()
        )
        size = df.groupby("date")["k"].transform("size")
        frames[path.stem] = df[size == 7].set_index(["date", "k"])
    opens = pd.DataFrame({t: f["open"].unstack()[0] for t, f in frames.items()})
    close = {
        k: pd.DataFrame({t: f["close"].unstack()[k] for t, f in frames.items()}) for k in range(7)
    }
    first = close[0] / opens - 1
    sigma_first = first.rolling(60).std().shift(1)
    rest = close[6] / close[0] - 1
    before_last = close[5] / opens - 1
    sigma_before = before_last.rolling(60).std().shift(1)
    last = close[6] / close[5] - 1
    rows = []
    for z in (0.5, 1.0, 1.5):
        up = (first / sigma_first >= z).astype(float)
        down = (first / sigma_first <= -z).astype(float)
        rows.append(
            report(
                f"first hour up {z}σ: buy bar-1 close -> day end (continue)", up, rest.fillna(0), 2
            )
        )
        rows.append(
            report(
                f"first hour down {z}σ: short bar-1 close -> day end (continue)",
                -down,
                rest.fillna(0),
                2,
            )
        )
        rows.append(
            report(
                f"first hour down {z}σ: buy bar-1 close -> day end (fade)", down, rest.fillna(0), 2
            )
        )
        rows.append(
            report(
                f"first hour up {z}σ: short bar-1 close -> day end (fade)", -up, rest.fillna(0), 2
            )
        )
        up_l = (before_last / sigma_before >= z).astype(float)
        dn_l = (before_last / sigma_before <= -z).astype(float)
        rows.append(report(f"day up {z}σ by 15:30: buy last hour", up_l, last.fillna(0), 2))
        rows.append(
            report(f"day down {z}σ by 15:30: buy last hour (fade)", dn_l, last.fillna(0), 2)
        )
    return rows


def main(daily_dir="data/sector_universe/daily", hourly_dir="data/sector_universe/hourly"):
    raw = pd.read_pickle(CACHE)
    tickers = [
        t for t in (p.stem for p in Path(daily_dir).glob("*.csv")) if t in raw["Close"].columns
    ]
    pd.set_option("display.width", 220)
    print("DAILY OPEN/CLOSE RULES")
    print(pd.DataFrame(daily_rules(raw, tickers)).round(2).to_string(index=False))
    print("\nHOURLY SESSION RULES")
    print(pd.DataFrame(session_rules(hourly_dir)).round(2).to_string(index=False))


if __name__ == "__main__":
    main(*sys.argv[1:])
