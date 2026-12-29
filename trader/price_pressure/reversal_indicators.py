"""Broad search for reversal indicators at the daily level.

Event: a stock has an extended trend (``TREND`` bars, >= ``MIN_Z`` sigma-sqrt(T)). Label: a
sigma-sqrt(H) close move against the trend comes before the same move with it. Features mix
stock price/volume, market breadth, VIX and relative strength, all oriented by trend direction.
Evaluation is expanding walk-forward by year, against a baseline of volatility/drift only.
"""

import sys
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import roc_auc_score

TREND = 10
H = 10
MIN_Z = 1.5
K = None  # fixed move size in daily sigmas; None scales it as sqrt(H)
START = "2016-11-21"
CACHE = Path("runs") / "daily_ohlcv.pkl"


def download(tickers):
    import yfinance as yf

    if CACHE.exists():
        return pd.read_pickle(CACHE)
    raw = yf.download(
        sorted({*tickers, "SPY", "^VIX"}), start=START, auto_adjust=True, progress=False
    )
    raw.index = pd.to_datetime(raw.index).tz_localize(None).normalize()
    pd.to_pickle(raw, CACHE)
    return raw


def rsi(close, n=14):
    delta = close.diff()
    up = delta.clip(lower=0).ewm(alpha=1 / n).mean()
    down = (-delta.clip(upper=0)).ewm(alpha=1 / n).mean()
    return 100 - 100 / (1 + up / down)


def first_hit(close, sigma, direction, horizon):
    """1 if the against-trend move arrives first, 0 if the with-trend move does, else nan."""
    against = np.full(close.shape, np.inf)
    along = np.full(close.shape, np.inf)
    scale = sigma * (K if K else np.sqrt(horizon))
    logc = np.log(close)
    for k in range(1, horizon + 1):
        move = (logc.shift(-k) - logc) / scale * direction
        valid = move.notna()
        a = ((move <= -1) & valid).to_numpy()
        w = ((move >= 1) & valid).to_numpy()
        against = np.where(a & np.isinf(against), k, against)
        along = np.where(w & np.isinf(along), k, along)
    out = np.where(against < along, 1.0, np.where(along < against, 0.0, np.nan))
    return pd.DataFrame(out, index=close.index, columns=close.columns)


def build(raw, tickers):
    px = {f: raw[f][tickers] for f in ("Open", "High", "Low", "Close", "Volume")}
    o, h, low, c, v = (px[k] for k in ("Open", "High", "Low", "Close", "Volume"))
    spy = raw["Close"]["SPY"]
    vix = raw["Close"]["^VIX"].reindex(c.index).ffill()
    r = np.log(c).diff()
    sigma = r.ewm(span=30).std()
    trend = np.log(c / c.shift(TREND)) / (sigma * np.sqrt(TREND))
    d = np.sign(trend).where(trend.abs() >= MIN_Z)
    label = first_hit(c, sigma, d, H)

    ma50, ma200 = c.rolling(50).mean(), c.rolling(200).mean()
    hi20, lo20 = h.rolling(20).max(), low.rolling(20).min()
    vol_ratio = v / v.rolling(60).mean()
    up_vol = (v * (r > 0)).rolling(TREND).sum()
    down_vol = (v * (r < 0)).rolling(TREND).sum()
    spy_r = np.log(spy).diff()
    spy_trend = np.log(spy / spy.shift(TREND)).reindex(c.index)
    breadth50 = (c > ma50).mean(axis=1)
    breadth_up = (c > c.shift(TREND)).mean(axis=1)
    newhigh = (c >= c.rolling(20).max()).mean(axis=1)
    newlow = (c <= c.rolling(20).min()).mean(axis=1)
    mkt_sigma = spy_r.ewm(span=30).std().reindex(c.index)
    bcast = lambda s: pd.DataFrame(  # noqa: E731
        np.repeat(s.to_numpy()[:, None], c.shape[1], axis=1), index=c.index, columns=c.columns
    )
    candle = (c - o) / (h - low).replace(0, np.nan)

    feats = {
        # stock price shape, signed so positive means "with the trend"
        "ret1": r / sigma * d,
        "ret3": np.log(c / c.shift(3)) / (sigma * np.sqrt(3)) * d,
        "trend_z": trend.abs(),
        "pos_in_20d_range": ((c - lo20) / (hi20 - lo20)).where(
            d > 0, 1 - (c - lo20) / (hi20 - lo20)
        ),
        "rsi_extreme": (rsi(c) - 50) * d,
        "gap": np.log(o / c.shift()) / sigma * d,
        "close_location": candle * d,
        "range_z": (h - low) / c / sigma,
        "dist_ma50": np.log(c / ma50) / sigma * d,
        "dist_ma200": np.log(c / ma200) / sigma * d,
        "streak": (np.sign(r) * d).rolling(TREND).sum(),
        "vol_of_vol": sigma / sigma.rolling(60).mean(),
        # volume
        "vol_ratio": vol_ratio,
        "vol_ratio_3": vol_ratio.rolling(3).mean(),
        "vol_dryup": vol_ratio.rolling(TREND).mean(),
        "vol_imbalance": ((up_vol - down_vol) / (up_vol + down_vol)) * d,
        "climax": vol_ratio * (r.abs() / sigma),
        # market / cross-section
        "spy_trend": bcast(spy_trend / (mkt_sigma * np.sqrt(TREND))) * d,
        "rel_strength": (np.log(c / c.shift(TREND)).sub(spy_trend, axis=0))
        / (sigma * np.sqrt(TREND))
        * d,
        "breadth50": bcast(breadth50) * d + (1 - d) / 2 * 0,
        "breadth_up": bcast(breadth_up),
        "new_high_minus_low": bcast(newhigh - newlow) * d,
        "dispersion": bcast((r.sub(r.mean(axis=1), axis=0)).std(axis=1)),
        "vix": bcast(vix),
        "vix_chg5": bcast(vix.pct_change(5)),
        "vix_pct": bcast(vix.rolling(252).rank(pct=True)),
        "spy_below_200": bcast((spy < spy.rolling(200).mean()).reindex(c.index).astype(float)),
    }
    base = {
        "dir": d,
        "trend_z_b": trend.abs(),
        "sigma_rank": sigma.rolling(252).rank(pct=True),
        "vix_b": bcast(vix),
    }
    stack = lambda f: f.stack(future_stack=True)  # noqa: E731
    table = pd.DataFrame({k: stack(f) for k, f in {**feats, **base, "label": label}.items()})
    table = table.replace([np.inf, -np.inf], np.nan)
    table = table[table["dir"].notna() & table["label"].notna()]
    return table, list(feats), list(base)


def fit_auc(table, cols, test_years):
    scores = pd.Series(np.nan, index=table.index)
    dates = table.index.get_level_values(0)
    for year in test_years:
        train = table[dates < pd.Timestamp(f"{year}-01-01") - pd.Timedelta(days=21)]
        test = table[(dates >= f"{year}-01-01") & (dates < f"{year + 1}-01-01")]
        if len(test) == 0:
            continue
        model = HistGradientBoostingClassifier(
            max_depth=3, learning_rate=0.04, max_iter=150, l2_regularization=5.0, random_state=0
        )
        model.fit(train[cols], train["label"])
        scores.loc[test.index] = model.predict_proba(test[cols])[:, 1]
    return scores


def month_bootstrap(frame, stat, n=500, seed=0):
    rng = np.random.default_rng(seed)
    groups = [g for _, g in frame.groupby(frame.index.get_level_values(0).to_period("M"))]
    values = []
    for _ in range(n):
        pick = rng.integers(0, len(groups), len(groups))
        values.append(stat(pd.concat([groups[i] for i in pick])))
    return np.percentile(values, [2.5, 97.5])


def univariate(table, feats):
    rows = []
    mid = table.index.get_level_values(0).to_series().quantile(0.5)
    dates = table.index.get_level_values(0)
    for f in feats:
        effect = []
        for part in (dates <= mid, dates > mid):
            sub = table[part]
            q = sub[f].rank(pct=True)
            top, bottom = sub[q >= 0.8], sub[q <= 0.2]
            effect.append(top["label"].mean() - bottom["label"].mean())
        auc = roc_auc_score(table["label"], table[f].fillna(table[f].median()))
        rows.append((f, effect[0], effect[1], auc))
    return pd.DataFrame(rows, columns=["feature", "q5-q1 1st half", "q5-q1 2nd half", "auc"])


def main(data_dir="data/sector_universe/daily"):
    tickers = sorted(p.stem for p in Path(data_dir).glob("*.csv"))
    raw = download(tickers)
    tickers = [t for t in tickers if t in raw["Close"].columns]
    table, feats, base = build(raw, tickers)
    print(
        f"events: {len(table)}, stocks: {len(tickers)}, base reversal rate {table['label'].mean():.3f}"
    )
    for direction, name in ((1, "after up-trends"), (-1, "after down-trends")):
        print(f"  {name}: {table[table['dir'] == direction]['label'].mean():.3f}")

    print("\nUnivariate (oriented features; sorted by consistency across halves)")
    uni = univariate(table, feats)
    uni["consistent"] = np.sign(uni["q5-q1 1st half"]) == np.sign(uni["q5-q1 2nd half"])
    uni["min_abs"] = uni[["q5-q1 1st half", "q5-q1 2nd half"]].abs().min(axis=1)
    print(uni.sort_values("min_abs", ascending=False).round(3).to_string(index=False))

    years = list(range(2020, 2027))
    base_cols = ["dir", "trend_z_b", "sigma_rank", "vix_b"]
    for label, cols in (("baseline", base_cols), ("baseline+all indicators", base_cols + feats)):
        table[label] = fit_auc(table, cols, years)
    oos = table[table["baseline"].notna()]
    print(f"\nWalk-forward {years[0]}-{years[-1]}, n={len(oos)}")
    print("year  n     baseline_auc  full_auc")
    for year, g in oos.groupby(oos.index.get_level_values(0).year):
        print(
            f"{year}  {len(g):5d}  {roc_auc_score(g['label'], g['baseline']):.3f}         "
            f"{roc_auc_score(g['label'], g['baseline+all indicators']):.3f}"
        )
    full, basel = oos["baseline+all indicators"], oos["baseline"]
    gain = roc_auc_score(oos["label"], full) - roc_auc_score(oos["label"], basel)
    ci = month_bootstrap(
        oos,
        lambda x: (
            roc_auc_score(x["label"], x["baseline+all indicators"])
            - roc_auc_score(x["label"], x["baseline"])
        ),
        n=200,
    )
    print(
        f"pooled AUC {roc_auc_score(oos['label'], basel):.3f} -> {roc_auc_score(oos['label'], full):.3f}"
    )
    print(f"gain {gain:+.4f}  95% CI [{ci[0]:+.4f}, {ci[1]:+.4f}]")

    print("\nReversal rate by predicted-score decile (full model) vs base")
    oos = oos.assign(decile=pd.qcut(full, 10, labels=False, duplicates="drop"))
    print(oos.groupby("decile")["label"].agg(["mean", "size"]).round(3).T.to_string())
    top = oos[oos["decile"] == 9]
    ci_top = month_bootstrap(top, lambda x: x["label"].mean(), n=200)
    print(
        f"top decile {top['label'].mean():.3f} CI [{ci_top[0]:.3f}, {ci_top[1]:.3f}]; "
        f"all {oos['label'].mean():.3f}"
    )


if __name__ == "__main__":
    main(*sys.argv[1:])
