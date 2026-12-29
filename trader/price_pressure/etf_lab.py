"""Multi-asset ETF strategy lab, 2004-2026: fixed-rule tactical allocation with costs and cash yield.

All parameters are textbook values chosen before looking at results (200-day trend, 12-month
momentum, top-3 sectors, inverse-vol weights). Rebalance monthly at month-end; trade next day.
Cash earns the 13-week T-bill yield; leverage above 1x pays T-bill + 1%.
"""

from pathlib import Path

import numpy as np
import pandas as pd

COST = 0.0005
CACHE = Path("runs") / "etf_prices.pkl"
EQUITY = ["SPY", "QQQ", "IWM", "EFA", "EEM"]
BONDS = ["TLT", "IEF", "LQD", "HYG"]
REAL = ["GLD", "VNQ"]
SECTORS = ["XLB", "XLE", "XLF", "XLI", "XLK", "XLP", "XLU", "XLV", "XLY"]
UNIVERSE = EQUITY + BONDS + REAL


def load():
    if CACHE.exists():
        return pd.read_pickle(CACHE)
    import yfinance as yf

    tickers = sorted(set(UNIVERSE + SECTORS + ["^IRX"]))
    raw = yf.download(tickers, start="2003-01-01", auto_adjust=True, progress=False)["Close"]
    raw.index = pd.to_datetime(raw.index).tz_localize(None).normalize()
    raw.to_pickle(CACHE)
    return raw


def month_end(index):
    s = index.to_series()
    return s.groupby(s.index.to_period("M")).transform("max") == s


def stats(p, rf):
    p, rf = p.dropna(), rf.reindex(p.index).fillna(0)
    years = len(p) / 252
    equity = (1 + p).cumprod()
    excess = p - rf
    return {
        "cagr%": 100 * (equity.iloc[-1] ** (1 / years) - 1),
        "vol%": 100 * p.std() * np.sqrt(252),
        "sharpe": excess.mean() / p.std() * np.sqrt(252),
        "maxdd%": 100 * (equity / equity.cummax() - 1).min(),
        "total_x": equity.iloc[-1],
    }


def main():
    px = load()
    cash_rate = (px["^IRX"].ffill() / 100 / 252).fillna(0.0)
    px = px.drop(columns="^IRX").ffill(limit=5)
    r = px.pct_change()
    ends = month_end(px.index)
    sma = px.rolling(200).mean()
    above = px > sma
    mom12 = px / px.shift(252) - 1
    mom6 = px / px.shift(126) - 1
    vol60 = r.rolling(60).std() * np.sqrt(252)
    zero = pd.DataFrame(0.0, index=px.index, columns=px.columns)

    def build(fn):
        return fn().where(ends).ffill().fillna(0.0)

    def bh():
        w = zero.copy()
        w["SPY"] = 1.0
        return w

    def sixty40():
        w = zero.copy()
        w["SPY"], w["IEF"] = 0.6, 0.4
        return w

    def trend_spy():
        w = zero.copy()
        w["SPY"] = above["SPY"].astype(float)
        return w

    def gtaa():
        w = zero.copy()
        for a in ("SPY", "EFA", "IEF", "VNQ", "GLD"):
            w[a] = 0.2 * above[a].astype(float)
        return w

    def dual():
        w = zero.copy()
        best_is_spy = mom12["SPY"] >= mom12["EFA"]
        best_mom = mom12[["SPY", "EFA"]].max(axis=1)
        risk_on = best_mom > 0
        w["SPY"] = (risk_on & best_is_spy).astype(float)
        w["EFA"] = (risk_on & ~best_is_spy).astype(float)
        w["IEF"] = (~risk_on).astype(float)
        return w

    def sector_rotation():
        w = zero.copy()
        rank = mom6[SECTORS].rank(axis=1, ascending=False)
        gate = above["SPY"]
        for s in SECTORS:
            w[s] = ((rank[s] <= 3) & gate).astype(float) / 3
        w["IEF"] = (~gate).astype(float) * above["IEF"]
        return w

    def tsmom_riskparity():
        qualified = (mom12[UNIVERSE] > 0).astype(float)
        inv = qualified / vol60[UNIVERSE]
        w = zero.copy()
        w[UNIVERSE] = inv.div(inv.sum(axis=1).replace(0, np.nan), axis=0).fillna(0.0)
        return w

    base = {
        "SPY buy&hold": build(bh),
        "60/40 SPY/IEF": build(sixty40),
        "SPY 200d trend": build(trend_spy),
        "GTAA 5-asset trend": build(gtaa),
        "dual momentum": build(dual),
        "sector rotation top3": build(sector_rotation),
        "trend risk-parity (11 ETFs)": build(tsmom_riskparity),
    }
    base["blend of 4 tactical"] = (
        base["GTAA 5-asset trend"]
        + base["dual momentum"]
        + base["sector rotation top3"]
        + base["trend risk-parity (11 ETFs)"]
    ) / 4

    def run(w):
        w = w.shift(1).fillna(0.0)
        gross = (w * r.fillna(0)).sum(axis=1)
        total = w.sum(axis=1)
        carry = (1 - total).clip(lower=0) * cash_rate - (total - 1).clip(lower=0) * (
            cash_rate + 0.01 / 252
        )
        return gross + carry - COST * w.diff().abs().sum(axis=1)

    start = "2005-01-01"
    out, series = [], {}
    for name, w in base.items():
        series[name] = run(w).loc[start:]
    for target in (0.10, 0.15):
        w = base["blend of 4 tactical"]
        net = run(w)
        vol = net.ewm(span=40).std().shift(1) * np.sqrt(252)
        scale = (target / vol).clip(0, 2.0).where(month_end(px.index)).ffill().fillna(0.0)
        series[f"blend vol-targeted {int(target * 100)}%"] = run(w.mul(scale, axis=0)).loc[start:]

    panel = pd.DataFrame(series)
    for name in panel:
        out.append({"strategy": name, **stats(panel[name], cash_rate)})
    pd.set_option("display.width", 200)
    print(f"{start} to {px.index[-1].date()}")
    print(pd.DataFrame(out).round(2).to_string(index=False))

    print("\nSharpe by period")
    cuts = [("2005-12", "2012"), ("2013", "2019"), ("2020", "2026")]
    table = {}
    for a, b in cuts:
        label = f"{a[:4]}-{b[:4]}"
        sub = panel.loc[a:b] if a != "2005-12" else panel.loc["2005":b]
        table[label] = {c: stats(sub[c], cash_rate)["sharpe"] for c in sub}
    print(pd.DataFrame(table).round(2).to_string())

    print("\nCalendar returns %: 2008, 2018, 2020, 2022")
    years = {y: (1 + panel.loc[str(y)]).prod() - 1 for y in (2008, 2018, 2020, 2022)}
    print((100 * pd.DataFrame(years)).round(1).to_string())


if __name__ == "__main__":
    main()
