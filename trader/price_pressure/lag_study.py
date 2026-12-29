"""What does the raw price path look like before a retracement (10 bars) or reversal (30 bars)?

Direction is the sign of the last 3-bar move. Retracement: price travels >= 1 sigma against that
direction within the next 3 bars. Reversal: that move comes before a >= 1 sigma move with it.
Lag features are the last L bar returns and absolute returns in sigma units, signed by direction.
"""

import sys
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression

from .data import read_prices
from .volatility import block_bootstrap_gain, summarize

SETTINGS = {
    "hourly": {"sigma": 140, "folds": "3MS", "first": "2024-10-01", "months": 3},
    "daily": {"sigma": 60, "folds": "6MS", "first": "2019-01-01", "months": 6},
}
BARS = 3
MAX_LAG = 30
LAGS = {"retrace": 10, "reversal": 30}


def stock_frame(path, frequency):
    cfg = SETTINGS[frequency]
    raw = read_prices(path, frequency).reset_index(drop=True)
    stamp = pd.to_datetime(raw.timestamp, utc=True)
    if frequency == "hourly":
        stamp = stamp.dt.tz_convert("America/New_York")
    day = stamp.dt.tz_localize(None).dt.normalize()
    close, high, low = (np.log(raw[c]) for c in ("close", "high", "low"))
    ret = close.diff()
    sigma = ret.rolling(cfg["sigma"]).std()
    direction = np.sign(close - close.shift(BARS))
    frame = pd.DataFrame({"date": day, "instrument": Path(path).stem, "direction": direction})
    frame["slot"] = (
        stamp.dt.hour * 2 + (stamp.dt.minute >= 30) if frequency == "hourly" else day.dt.weekday
    )
    for lag in range(MAX_LAG):
        frame[f"r{lag}"] = ret.shift(lag) / sigma
    frame["range_5"] = (high - low).rolling(5).mean() / sigma
    frame["range_20"] = (high - low).rolling(20).mean() / sigma
    with_first = np.full(len(raw), np.nan)
    against_any = np.zeros(len(raw), dtype=bool)
    undecided = np.ones(len(raw), dtype=bool)
    for k in range(1, BARS + 1):
        up = ((high.shift(-k) - close) / sigma).to_numpy()
        down = ((close - low.shift(-k)) / sigma).to_numpy()
        with_hit = np.where(direction > 0, up, down) >= 1
        against_hit = np.where(direction > 0, down, up) >= 1
        against_any |= against_hit
        decided = undecided & (with_hit | against_hit)
        with_first[decided & with_hit & ~against_hit] = 1.0
        with_first[decided & against_hit & ~with_hit] = 0.0
        undecided &= ~decided
    complete = high.shift(-BARS).notna().to_numpy() & sigma.notna().to_numpy()
    if frequency == "hourly":
        complete &= (day.shift(-BARS) == day).to_numpy()
    ok = complete & (direction != 0).to_numpy()
    frame["retrace"] = np.where(ok, against_any.astype(float), np.nan)
    frame["reversal"] = np.where(ok, 1.0 - with_first, np.nan)
    return frame.dropna(subset=[*(f"r{k}" for k in range(MAX_LAG)), "range_20", "retrace"])


def load(data_dir, frequency):
    paths = sorted(Path(data_dir).glob("*.csv"))
    table = pd.concat([stock_frame(p, frequency) for p in paths], ignore_index=True)
    return table.sort_values(["date", "instrument"]).reset_index(drop=True)


def lag_features(table, lags):
    signed = pd.concat(
        [(table[f"r{k}"] * table.direction).rename(f"s{k}") for k in range(lags)], axis=1
    )
    absolute = pd.concat([table[f"r{k}"].abs().rename(f"a{k}") for k in range(lags)], axis=1)
    return signed, absolute


def baseline_design(table):
    slots = pd.get_dummies(table.slot, prefix="slot").astype(float)
    return pd.concat([slots, table[["range_5", "range_20"]]], axis=1)


def fold_predictions(table, designs, label, usable, start, months):
    end = start + pd.DateOffset(months=months)
    before = (table.date < start - pd.Timedelta(days=7)) & usable
    test = (table.date >= start) & (table.date < end) & usable
    if test.sum() < 200 or before.sum() < 5000:
        return None
    out = {}
    for name, design in designs.items():
        if name == "boosted_path":
            model = HistGradientBoostingClassifier(
                max_depth=3,
                learning_rate=0.04,
                max_iter=200,
                l2_regularization=10.0,
                random_state=1,
            )
            fitted = model.fit(design[before], label[before])
            p = fitted.predict_proba(design[test])[:, 1]
        else:
            mean, spread = design[before].mean(), design[before].std().replace(0, 1)
            scaled = (design - mean) / spread
            fitted = LogisticRegression(C=0.1, max_iter=400).fit(scaled[before], label[before])
            p = fitted.predict_proba(scaled[test])[:, 1]
        part = table.loc[test, ["date"]].copy()
        part["y"] = label[test].astype(int).to_numpy()
        part["p"], part["base"] = p, float(label[before].mean())
        out[name] = part
    return out


def stratified_lag_effects(table, label, lags):
    frame = table[table[label].notna()].copy()
    frame["vol_bin"] = pd.qcut(frame.range_20, 3, labels=False)
    keys = ["slot", "vol_bin"]
    signed, absolute = lag_features(frame, lags)
    rows = []
    for name, features in (("signed", signed), ("abs", absolute)):
        for column in features.columns:
            pct = features[column].groupby([frame[k] for k in keys]).rank(pct=True)
            hi, lo = (pct > 0.8), (pct <= 0.2)
            diffs, variances, weights = [], [], []
            for idx in frame.groupby(keys).groups.values():
                y = frame.loc[idx, label]
                top, bottom = y[hi[idx]], y[lo[idx]]
                if len(top) < 20 or len(bottom) < 20:
                    continue
                p = y.mean()
                diffs.append(top.mean() - bottom.mean())
                variances.append(p * (1 - p) * (1 / len(top) + 1 / len(bottom)))
                weights.append(len(top) + len(bottom))
            w = np.array(weights) / sum(weights)
            effect = float((np.array(diffs) * w).sum())
            error = float(np.sqrt((np.array(variances) * w**2).sum()))
            rows.append((name, int(column[1:]) + 1, effect, effect / error))
    return pd.DataFrame(rows, columns=["kind", "lag", "top_minus_bottom", "z"])


def main(data_dir, frequency):
    cfg = SETTINGS[frequency]
    table = load(data_dir, frequency)
    print(f"{frequency}: {len(table)} rows, {table.instrument.nunique()} stocks")
    for label, lags in LAGS.items():
        usable = table[label].notna()
        y = table[label].fillna(0)
        signed, absolute = lag_features(table, lags)
        base = baseline_design(table)
        designs = {
            "baseline": base,
            "linear_path": pd.concat([base, signed, absolute], axis=1),
            "boosted_path": pd.concat([base, signed, absolute], axis=1),
        }
        results = {name: [] for name in designs}
        for start in pd.date_range(cfg["first"], table.date.max(), freq=cfg["folds"]):
            fold = fold_predictions(table, designs, y, usable, start, cfg["months"])
            if fold:
                for name, part in fold.items():
                    results[name].append(part)
        frames = {n: pd.concat(parts, ignore_index=True) for n, parts in results.items()}
        print(f"\n== {frequency} {label}: path of last {lags} bars, rate {y[usable].mean():.3f}")
        for name, frame in frames.items():
            summary = summarize(frame)
            print(f"  {name:13s} AUC {summary['auc']:.3f}  rows {summary['rows']}")
        for name in ("linear_path", "boosted_path"):
            gain = block_bootstrap_gain(frames[name], frames["baseline"])
            print(
                f"  gain of {name} over baseline: {gain[0]:+.5f} [{gain[1]:+.5f}, {gain[2]:+.5f}]"
            )
        effects = stratified_lag_effects(table, label, lags)
        top = effects.reindex(effects.z.abs().sort_values(ascending=False).index).head(8)
        print("  strongest single lags (top minus bottom quintile, vol/time held fixed):")
        print(top.round(3).to_string(index=False))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
