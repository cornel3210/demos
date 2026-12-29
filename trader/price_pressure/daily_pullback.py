"""Daily pullback model: after the current 3-day direction, will price retrace 1 sigma within the
next 3 days, and will it extend 1 sigma before retracing?

Decisions are made at a daily close using completed bars only. Sigma is the trailing 60-day
standard deviation of daily log returns. The baseline uses weekday and volatility only.
"""

import json
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression

from .data import read_prices
from .volatility import SECTOR_OF, block_bootstrap_gain, summarize

BARS = 3
THRESHOLD = 1.0
SIGMA_WINDOW = 60
BASELINE = ["range_5", "range_20", "last_range", "sigma_ratio"]
TREND = [
    "ret_1",
    "ret_3",
    "ret_5",
    "ret_10",
    "ret_20",
    "range_position",
    "run_length",
    "gap",
    "close_location",
]


def stock_table(path):
    raw = read_prices(path, "daily").reset_index(drop=True)
    day = pd.to_datetime(raw.timestamp, utc=True).dt.tz_localize(None).dt.normalize()
    close, high, low = (np.log(raw[c]) for c in ("close", "high", "low"))
    ret = close.diff()
    sigma = ret.rolling(SIGMA_WINDOW).std()
    span = high - low
    direction = np.sign(close - close.shift(BARS))
    features = pd.DataFrame(
        {
            "date": day,
            "instrument": Path(path).stem,
            "weekday": day.dt.weekday,
            "sigma": sigma,
            "last_range": span / sigma,
            "range_5": span.rolling(5).mean() / sigma,
            "range_20": span.rolling(20).mean() / sigma,
            "sigma_ratio": ret.rolling(10).std() / sigma,
            "ret_1": ret / sigma,
            "gap": (np.log(raw.open) - close.shift(1)) / sigma,
            "close_location": (close - low) / span.replace(0, np.nan),
            "range_position": (close - low.rolling(20).min())
            / (high.rolling(20).max() - low.rolling(20).min()),
            "direction": direction,
        }
    )
    for n in (3, 5, 10, 20):
        features[f"ret_{n}"] = (close - close.shift(n)) / (sigma * np.sqrt(n))
    sign = np.sign(ret).to_numpy()
    run = np.ones(len(ret))
    for i in range(1, len(ret)):
        if sign[i] != 0 and sign[i] == sign[i - 1]:
            run[i] = run[i - 1] + 1
    features["run_length"] = run * sign
    with_first = np.full(len(raw), np.nan)
    against_any = np.zeros(len(raw), dtype=bool)
    undecided = np.ones(len(raw), dtype=bool)
    for k in range(1, BARS + 1):
        up = ((high.shift(-k) - close) / sigma).to_numpy()
        down = ((close - low.shift(-k)) / sigma).to_numpy()
        with_hit = np.where(direction > 0, up, down) >= THRESHOLD
        against_hit = np.where(direction > 0, down, up) >= THRESHOLD
        against_any |= against_hit
        decided = undecided & (with_hit | against_hit)
        with_first[decided & with_hit & ~against_hit] = 1.0
        with_first[decided & against_hit & ~with_hit] = 0.0
        undecided &= ~decided
    complete = high.shift(-BARS).notna().to_numpy() & sigma.notna().to_numpy()
    features["retrace"] = np.where(complete & (direction != 0), against_any.astype(float), np.nan)
    features["extend_first"] = np.where(complete & (direction != 0), with_first, np.nan)
    return features.dropna(subset=[*BASELINE, *TREND, "retrace"])


def build_table(data_dir):
    table = pd.concat(
        [stock_table(p) for p in sorted(Path(data_dir).glob("*.csv"))], ignore_index=True
    )
    table["sector"] = table.instrument.map(SECTOR_OF).fillna("other")
    return table.sort_values(["date", "instrument"]).reset_index(drop=True)


def weekday_design(table, columns):
    days = pd.get_dummies(table.weekday, prefix="day").astype(float)
    # direction-aware trend features: positive means with the current 3-day direction
    signed = table[columns].astype(float).mul(table.direction, axis=0).add_suffix("_dir")
    return days, pd.concat([days, table[columns].astype(float), signed], axis=1)


def fit_fold(table, baseline, features, label, usable, start, kind):
    end = start + pd.DateOffset(months=6)
    before = (table.date < start - pd.Timedelta(days=7)) & usable
    test = (table.date >= start) & (table.date < end) & usable
    if test.sum() < 500 or before.sum() < 5000:
        return None
    if kind == "baseline":
        mean, spread = baseline[before].mean(), baseline[before].std().replace(0, 1)
        scaled = (baseline - mean) / spread
        fitted = LogisticRegression(C=1.0, max_iter=300).fit(scaled[before], label[before])
        p = fitted.predict_proba(scaled[test])[:, 1]
    else:
        model = HistGradientBoostingClassifier(
            max_depth=2, learning_rate=0.04, max_iter=150, l2_regularization=10.0, random_state=1
        )
        p = model.fit(features[before], label[before]).predict_proba(features[test])[:, 1]
    part = table.loc[test, ["date", "instrument", "sector", "weekday"]].copy()
    part["y"] = label[test].astype(int).to_numpy()
    part["p"] = p
    part["base"] = float(label[before].mean())
    return part


def evaluate(data_dir, output, first="2019-01-01"):
    table = build_table(data_dir)
    days, features = weekday_design(table, TREND)
    baseline = pd.concat([days, table[BASELINE].astype(float)], axis=1)
    report = {"instruments": int(table.instrument.nunique()), "rows": len(table)}
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    for target in ("retrace", "extend_first"):
        usable = table[target].notna()
        label = table[target].fillna(0)
        results = {}
        for kind in ("boosted", "baseline"):
            parts = [
                fit_fold(table, baseline, features, label, usable, start, kind)
                for start in pd.date_range(first, table.date.max(), freq="6MS")
            ]
            results[kind] = pd.concat([p for p in parts if p is not None], ignore_index=True)
        boosted, base = results["boosted"], results["baseline"]
        report[target] = {
            "boosted": summarize(boosted),
            "weekday_and_volatility_baseline": summarize(base),
            "log_loss_gain_over_baseline": block_bootstrap_gain(boosted, base),
            "by_weekday": {
                ["Mon", "Tue", "Wed", "Thu", "Fri"][int(d)]: summarize(g)
                for d, g in base.groupby("weekday")
                if int(d) < 5
            },
        }
    (output / "report.json").write_text(json.dumps(report, indent=2, allow_nan=False))
    return report
