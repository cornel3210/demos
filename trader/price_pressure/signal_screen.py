"""Large-scale signal screen on ~470 stocks with nested validation and multiple-testing control.

Each signal is a cross-sectional score known at the close of day t. A portfolio is formed at the
next open and held h days (h in HORIZONS, non-overlapping). Returns are abnormal (minus the
cross-sectional mean). Strategies: long-short top/bottom decile (costs 4 sides) and long-only top
decile minus universe (costs 2 sides). Discovery 2017-07..2021-12, confirmation 2022+ with the
direction frozen from discovery.
"""

import sys
import warnings

import numpy as np
import pandas as pd

warnings.filterwarnings("ignore", category=RuntimeWarning)

COST = 0.0005
HORIZONS = (1, 5, 20, 60)
SPLIT = "2022-01-01"
FIRST = "2017-07-01"
DECILE = 0.1


def load(path="runs/sp500_ohlcv.pkl", lst="runs/sp500_list.csv"):
    raw = pd.read_pickle(path)
    keep = [
        t
        for t in raw["Close"].columns
        if raw["Close"][t].notna().sum() >= 1500 and t not in ("SPY", "^VIX")
    ]
    data = {f: raw[f][keep] for f in ("Open", "High", "Low", "Close", "Volume")}
    data["SPY"], data["VIX"] = raw["Close"]["SPY"], raw["Close"]["^VIX"]
    sectors = pd.read_csv(lst).set_index("Symbol")["GICS Sector"].reindex(keep)
    return data, sectors


def rsi(close, n):
    delta = close.diff()
    up = delta.clip(lower=0).ewm(alpha=1 / n, adjust=False).mean()
    down = (-delta.clip(upper=0)).ewm(alpha=1 / n, adjust=False).mean()
    return 100 - 100 / (1 + up / down)


def signal_library(data, sectors):
    o, h, low, c, v = (data[k] for k in ("Open", "High", "Low", "Close", "Volume"))
    v = v.replace(0, np.nan)
    spy = data["SPY"].reindex(c.index)
    r = c.pct_change()
    spy_r = spy.pct_change()
    lc = np.log(c)
    t = pd.Series(np.arange(len(c), dtype=float), index=c.index)
    rng = (h - low).replace(0, np.nan)
    overnight, intraday = o / c.shift() - 1, c / o - 1

    def sector_demean(frame):
        out = frame.copy()
        for s in sectors.dropna().unique():
            cols = sectors.index[sectors == s]
            out[cols] = frame[cols].sub(frame[cols].mean(axis=1), axis=0)
        return out

    for k in (1, 2, 3, 5, 10, 21, 63, 126, 252):
        yield f"ret_{k}", c / c.shift(k) - 1
    yield "mom_12_1", c.shift(21) / c.shift(252) - 1
    yield "mom_6_1", c.shift(21) / c.shift(126) - 1
    yield "high_52w_prox", c / c.rolling(252).max()
    yield "low_52w_prox", c / c.rolling(252).min()
    yield "high_20d_prox", c / c.rolling(20).max()
    yield "high_60d_prox", c / c.rolling(60).max()
    for n in (10, 20, 50, 100, 200):
        yield f"dist_ma{n}", c / c.rolling(n).mean() - 1
    yield "ma50_over_ma200", c.rolling(50).mean() / c.rolling(200).mean()
    yield "ma20_over_ma100", c.rolling(20).mean() / c.rolling(100).mean()
    for n in (2, 3, 14):
        yield f"rsi_{n}", rsi(c, n)
    yield "bollinger_z20", (c - c.rolling(20).mean()) / c.rolling(20).std()
    yield "stoch_k14", (c - low.rolling(14).min()) / (h.rolling(14).max() - low.rolling(14).min())
    yield "vol_20", r.rolling(20).std()
    yield "vol_60", r.rolling(60).std()
    yield "vol_ratio_5_60", r.rolling(5).std() / r.rolling(60).std()
    yield "atr_pct_14", ((h - low) / c).rolling(14).mean()
    yield "nr7", (h - low) / (h - low).rolling(7).max()
    yield "bb_width_rank", (c.rolling(20).std() / c.rolling(20).mean()).rolling(120).rank(pct=True)
    cov = r.mul(spy_r, axis=0).rolling(60).mean() - r.rolling(60).mean().mul(
        spy_r.rolling(60).mean(), axis=0
    )
    beta = cov.div(spy_r.rolling(60).var(), axis=0)
    yield "beta_60", beta
    yield "idio_vol_60", (r - beta.mul(spy_r, axis=0)).rolling(60).std()
    yield "skew_60", r.rolling(60).skew()
    yield "kurt_60", r.rolling(60).kurt()
    yield "max_ret_21", r.rolling(21).max()
    yield "min_ret_21", r.rolling(21).min()
    yield "downside_vol_60", r.clip(upper=0).rolling(60).std()
    yield "close_location", (c - low) / rng
    yield "close_location_5", ((c - low) / rng).rolling(5).mean()
    yield "body_ratio", (c - o) / rng
    yield "upper_shadow", (h - np.maximum(o, c)) / rng
    yield "lower_shadow", (np.minimum(o, c) - low) / rng
    yield "gap_1", overnight
    yield "overnight_5", overnight.rolling(5).sum()
    yield "intraday_5", intraday.rolling(5).sum()
    yield "overnight_21", overnight.rolling(21).sum()
    yield "intraday_21", intraday.rolling(21).sum()
    yield "outside_bar_strength", rng / rng.shift()
    yield "up_days_10", (r > 0).rolling(10).sum()
    yield "up_days_21", (r > 0).rolling(21).sum()
    for n in (10, 20, 55):
        yield (
            f"donchian_pos_{n}",
            (c - low.rolling(n).min()) / (h.rolling(n).max() - low.rolling(n).min()),
        )
    yield "new_highs_20", (c >= c.rolling(20).max()).rolling(20).sum()
    yield "volume_ratio_1_20", v / v.rolling(20).mean()
    yield "volume_ratio_5_60", v.rolling(5).mean() / v.rolling(60).mean()
    yield "dollar_volume_log", np.log(v * c).rolling(20).mean()
    yield "signed_volume_1", np.sign(r) * v / v.rolling(20).mean()
    yield "obv_20", (np.sign(r) * v).rolling(20).sum() / v.rolling(20).sum()
    yield "amihud_20", (r.abs() / (v * c)).rolling(20).mean()
    yield "price_volume_corr_20", r.rolling(20).corr(v.pct_change())
    yield "rel_spy_21", (c / c.shift(21) - 1).sub(spy / spy.shift(21) - 1, axis=0)
    yield "rel_spy_63", (c / c.shift(63) - 1).sub(spy / spy.shift(63) - 1, axis=0)
    yield "sector_rel_5", sector_demean(c / c.shift(5) - 1)
    yield "sector_rel_21", sector_demean(c / c.shift(21) - 1)
    yield "residual_mom_63", (r - beta.mul(spy_r, axis=0)).rolling(63).sum()
    yield "trend_corr_60", lc.rolling(60).corr(t)
    yield "trend_corr_20", lc.rolling(20).corr(t)
    yield "efficiency_20", (c - c.shift(20)) / c.diff().abs().rolling(20).sum()
    yield (
        "info_discreteness_126",
        np.sign(c / c.shift(126) - 1) * ((r < 0).rolling(126).mean() - (r > 0).rolling(126).mean()),
    )
    yield "autocorr_60", r.rolling(60).corr(r.shift())
    yield "price_level_log", lc


def evaluate(scores, fwd, rebalance_rows):
    """Return per-rebalance (long-short, long-only excess) gross returns for the given rows."""
    s = scores.iloc[rebalance_rows]
    rank = s.rank(axis=1, pct=True).to_numpy()
    ret = fwd.iloc[rebalance_rows].to_numpy()
    valid = ~np.isnan(rank) & ~np.isnan(ret)
    top, bottom = (rank >= 1 - DECILE) & valid, (rank <= DECILE) & valid
    cross_mean = np.where(valid, ret, np.nan)
    with np.errstate(all="ignore"):
        m = np.nanmean(cross_mean, axis=1)
        long = np.nansum(np.where(top, ret, 0), axis=1) / top.sum(axis=1)
        short = np.nansum(np.where(bottom, ret, 0), axis=1) / bottom.sum(axis=1)
    return pd.DataFrame({"ls": long - short, "lo": long - m}, index=s.index).dropna()


def tstat(x):
    return x.mean() / x.std() * np.sqrt(len(x)) if len(x) > 3 and x.std() > 0 else np.nan


def main(out="runs/signal_screen.csv"):
    data, sectors = load()
    c, o = data["Close"], data["Open"]
    print(f"{c.shape[1]} stocks, {c.index[0].date()} to {c.index[-1].date()}")
    index = c.index
    spy = data["SPY"].reindex(index)
    ret, spy_ret = c.pct_change(), spy.pct_change()
    cov = ret.mul(spy_ret, axis=0).rolling(60).mean() - ret.rolling(60).mean().mul(
        spy_ret.rolling(60).mean(), axis=0
    )
    beta = cov.div(spy_ret.rolling(60).var(), axis=0).clip(-1, 3).fillna(1.0)
    raw_fwd = {hh: c.shift(-hh) / o.shift(-1) - 1 for hh in HORIZONS}
    # market-hedged: remove each stock's beta times the equal-weight market, then centre
    fwd = {}
    for hh, f in raw_fwd.items():
        resid = f - beta.mul(f.mean(axis=1), axis=0)
        fwd[hh] = resid.sub(resid.mean(axis=1), axis=0)
    rows_by_h = {}
    for hh in HORIZONS:
        pos = np.arange(0, len(index) - hh - 2, hh)
        pos = pos[index[pos] >= FIRST]
        rows_by_h[hh] = pos
    results = []
    for name, score in signal_library(data, sectors):
        for hh in HORIZONS:
            res = evaluate(score, fwd[hh], rows_by_h[hh])
            disc, conf = res[res.index < SPLIT], res[res.index >= SPLIT]
            for strat, legs in (("ls", 4), ("lo", 2)):
                cost = legs * COST
                d_gross, c_gross = disc[strat], conf[strat]
                direction = 1.0 if d_gross.mean() >= 0 else -1.0
                d_net = direction * d_gross - cost
                c_net = direction * c_gross - cost
                results.append(
                    {
                        "signal": name,
                        "h": hh,
                        "strat": strat,
                        "dir": int(direction),
                        "n_disc": len(d_net),
                        "disc_gross_bps": 1e4 * (direction * d_gross).mean(),
                        "disc_net_bps": 1e4 * d_net.mean(),
                        "disc_t": tstat(d_net),
                        "n_conf": len(c_net),
                        "conf_gross_bps": 1e4 * (direction * c_gross).mean(),
                        "conf_net_bps": 1e4 * c_net.mean(),
                        "conf_t": tstat(c_net),
                    }
                )
    table = pd.DataFrame(results)
    table.to_csv(out, index=False)
    print(
        f"tests run: {len(table)} (signals x horizons x strategies; direction chosen on discovery)"
    )
    sel = table[(table["disc_t"] >= 2.5) & (table["disc_net_bps"] > 0)]
    print(f"discovery-significant after costs (t>=2.5): {len(sel)}")
    ok = sel[(sel["conf_t"] >= 1.65) & (sel["conf_net_bps"] > 0)]
    print(f"confirmed out-of-sample (net t>=1.65): {len(ok)}")
    pd.set_option("display.width", 220)
    cols = [
        "signal",
        "h",
        "strat",
        "dir",
        "disc_gross_bps",
        "disc_net_bps",
        "disc_t",
        "conf_gross_bps",
        "conf_net_bps",
        "conf_t",
    ]
    print("\nConfirmed signals:")
    print(ok.sort_values("conf_t", ascending=False)[cols].round(2).head(30).to_string(index=False))
    print("\nTop discovery gross (before costs), with their out-of-sample net:")
    top = table.sort_values("disc_gross_bps", ascending=False).head(15)
    print(top[cols].round(2).to_string(index=False))
    print(
        "\nBest out-of-sample net regardless of discovery (diagnostic, subject to selection bias):"
    )
    print(
        table.sort_values("conf_net_bps", ascending=False)[cols]
        .head(10)
        .round(2)
        .to_string(index=False)
    )


if __name__ == "__main__":
    main(*sys.argv[1:])
