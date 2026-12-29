"""Reversal definition x lookback grid.

Trend: sign of the last T-bar move, required to exceed 1 sigma*sqrt(T). Reversal at horizon H:
the close moves sigma*sqrt(H) against the trend before it moves that far with it, within H bars.
Features describe the last L bars (oriented so the trend points up). Selection uses a validation
period; the reported gain is on a later test period. Baseline: slot, volatility, trend direction.
"""

import sys
from pathlib import Path

import numpy as np
import pandas as pd
from numpy.lib.stride_tricks import sliding_window_view
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import roc_auc_score

from .data import read_prices
from .lag_study import SETTINGS

TRENDS = (3, 10, 20)
HORIZONS = (3, 10, 20)
LOOKBACKS = (5, 10, 20, 30, 60, 100)
EMBARGO_DAYS = {"daily": 30, "hourly": 10}


def window_features(close, direction, sigma, length):
    padded = np.concatenate([np.full(length, np.nan), close])
    windows = sliding_window_view(padded, length + 1)
    oriented = (windows - windows[:, -1:]) * direction[:, None]
    steps = np.abs(np.diff(windows, axis=1))
    net = -oriented[:, 0]
    with np.errstate(invalid="ignore", divide="ignore"):
        return {
            f"net_{length}": net / (sigma * np.sqrt(length)),
            f"eff_{length}": net / steps.sum(axis=1),
            f"span_{length}": (oriented.max(axis=1) - oriented.min(axis=1)) / sigma,
            f"above_{length}": oriented.max(axis=1) / sigma,
            f"below_{length}": -oriented.min(axis=1) / sigma,
            f"peak_ago_{length}": (length - np.argmax(oriented, axis=1)) / length,
            f"trough_ago_{length}": (length - np.argmin(oriented, axis=1)) / length,
            f"vol_{length}": np.nanstd(np.diff(windows, axis=1), axis=1) / sigma,
        }


def stock_frame(path, frequency, trend):
    cfg = SETTINGS[frequency]
    raw = read_prices(path, frequency).reset_index(drop=True)
    stamp = pd.to_datetime(raw.timestamp, utc=True)
    if frequency == "hourly":
        stamp = stamp.dt.tz_convert("America/New_York")
    day = stamp.dt.tz_localize(None).dt.normalize()
    close, high, low, open_ = (np.log(raw[c]) for c in ("close", "high", "low", "open"))
    sigma = close.diff().rolling(cfg["sigma"]).std()
    move = close - close.shift(trend)
    direction = np.sign(move)
    qualified = (move.abs() >= sigma * np.sqrt(trend)).to_numpy()
    span = (high - low).replace(0, np.nan)
    toward = np.where(
        direction > 0, high - np.maximum(close, open_), np.minimum(close, open_) - low
    )
    away = np.where(direction > 0, np.minimum(close, open_) - low, high - np.maximum(close, open_))
    sig, dirs, closes = sigma.to_numpy(), direction.to_numpy(), close.to_numpy()
    data = {
        "date": day,
        "instrument": Path(path).stem,
        "direction": direction,
        "slot": stamp.dt.hour * 2 + (stamp.dt.minute >= 30)
        if frequency == "hourly"
        else day.dt.weekday,
        "range_5": (high - low).rolling(5).mean() / sigma,
        "range_20": (high - low).rolling(20).mean() / sigma,
        "body": (close - open_) * direction / span,
        "wick_toward": toward / span,
        "wick_away": away / span,
        "last_range": span / sigma,
    }
    for length in LOOKBACKS:
        data.update(window_features(closes, dirs, sig, length))
    forward = np.column_stack(
        [((close.shift(-k) - close) * direction).to_numpy() for k in range(1, max(HORIZONS) + 1)]
    )
    for horizon in HORIZONS:
        theta = (sigma * np.sqrt(horizon)).to_numpy()[:, None]
        sub = forward[:, :horizon]
        with_hit, against_hit = sub >= theta, sub <= -theta
        first_with = np.where(with_hit.any(axis=1), with_hit.argmax(axis=1), 999)
        first_against = np.where(against_hit.any(axis=1), against_hit.argmax(axis=1), 999)
        label = np.where(
            first_against < first_with, 1.0, np.where(first_with < first_against, 0.0, np.nan)
        )
        label[~qualified | ~np.isfinite(sig) | ~np.isfinite(forward[:, horizon - 1])] = np.nan
        data[f"rev_{horizon}"] = label
    frame = pd.DataFrame(data)
    return frame.dropna(subset=["range_20", "body", f"net_{LOOKBACKS[-1]}"])


def fit_auc(model_cols, train, valid, test, label):
    model = HistGradientBoostingClassifier(
        max_depth=3, learning_rate=0.06, max_iter=120, l2_regularization=10.0, random_state=1
    )
    model.fit(train[model_cols], train[label])
    return [
        roc_auc_score(part[label], model.predict_proba(part[model_cols])[:, 1])
        for part in (valid, test)
    ]


def run_trend(paths, frequency, trend, rows):
    table = pd.concat([stock_frame(p, frequency, trend) for p in paths], ignore_index=True)
    slots = pd.get_dummies(table.slot, prefix="slot").astype(float)
    table = pd.concat([table, slots], axis=1)
    dates = table.date.sort_values()
    cut_valid, cut_test = dates.iloc[int(len(dates) * 0.55)], dates.iloc[int(len(dates) * 0.75)]
    gap = pd.Timedelta(days=EMBARGO_DAYS[frequency])
    base = ["range_5", "range_20", "direction", *slots.columns]
    candle = ["body", "wick_toward", "wick_away", "last_range"]
    for horizon in HORIZONS:
        label = f"rev_{horizon}"
        usable = table[table[label].notna()]
        train = usable[usable.date < cut_valid - gap]
        valid = usable[(usable.date >= cut_valid) & (usable.date < cut_test - gap)]
        test = usable[usable.date >= cut_test]
        base_valid, base_test = fit_auc(base, train, valid, test, label)
        candle_auc = fit_auc([*base, *candle], train, valid, test, label)
        record = {
            "trend": trend, "horizon": horizon, "n": len(usable), "rate": usable[label].mean(),
            "base_valid": base_valid, "base_test": base_test,
            "candle_gain_valid": candle_auc[0] - base_valid,
            "candle_gain_test": candle_auc[1] - base_test,
        }  # fmt: skip
        for length in LOOKBACKS:
            cols = [
                c for c in table.columns if c.endswith(f"_{length}") and not c.startswith("rev_")
            ]
            auc = fit_auc([*base, *candle, *cols], train, valid, test, label)
            record[f"valid_{length}"] = auc[0] - base_valid
            record[f"test_{length}"] = auc[1] - base_test
        rows.append(record)
        print(
            f"  T={trend} H={horizon} n={len(usable)} rate={record['rate']:.3f} "
            f"base AUC valid/test {base_valid:.3f}/{base_test:.3f}",
            flush=True,
        )


def main(data_dir, frequency):
    paths = sorted(Path(data_dir).glob("*.csv"))
    rows = []
    for trend in TRENDS:
        run_trend(paths, frequency, trend, rows)
    result = pd.DataFrame(rows)
    pd.set_option("display.width", 250)
    print("\nAUC gain over baseline (slot+volatility+direction), by lookback; V=validation T=test")
    cols = ["trend", "horizon", "candle_gain_valid", "candle_gain_test"]
    for length in LOOKBACKS:
        cols += [f"valid_{length}", f"test_{length}"]
    print(result[cols].round(3).to_string(index=False))
    valid_cols = [f"valid_{n}" for n in LOOKBACKS]
    test_cols = [f"test_{n}" for n in LOOKBACKS]
    flat = [
        (r.trend, r.horizon, n, getattr(r, f"valid_{n}"), getattr(r, f"test_{n}"))
        for r in result.itertuples()
        for n in LOOKBACKS
    ]
    best = max(flat, key=lambda x: x[3])
    print(
        f"\nbest on validation: trend={best[0]} horizon={best[1]} lookback={best[2]} "
        f"valid gain {best[3]:+.3f} -> test gain {best[4]:+.3f}"
    )
    print(
        f"mean test gain over all {len(flat)} combinations {np.mean([f[4] for f in flat]):+.4f}; "
        f"combinations with test gain > +0.01: {sum(f[4] > 0.01 for f in flat)}"
    )
    print("mean test gain by lookback:", result[test_cols].mean().round(4).to_dict())
    print("mean valid gain by lookback:", result[valid_cols].mean().round(4).to_dict())
    result.to_csv(f"runs\\reversal_grid_{frequency}.csv", index=False)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
