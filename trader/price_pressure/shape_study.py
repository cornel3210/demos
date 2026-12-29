"""Shapes and bar characteristics before retracements (10 bars) and reversals (30 bars).

Windows are oriented so the current 3-bar trend points up, then (a) clustered by shape and
(b) described with interpretable characteristics. Everything is fitted on the early part of the
sample and checked on the later part.
"""

import sys
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.cluster import KMeans
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.metrics import roc_auc_score
from sklearn.tree import DecisionTreeClassifier, export_text

from .data import read_prices
from .lag_study import BARS, LAGS, SETTINGS

SPLIT = {"daily": "2023-01-01", "hourly": "2025-06-01"}
POINTS = 10


def window_shape(close, length, sigma):
    """Oriented path of the last `length` closes, as min-max shape and a few descriptors."""
    values = close.to_numpy()
    shapes = np.full((len(values), POINTS), np.nan)
    extra = np.full((len(values), 6), np.nan)
    grid = np.linspace(0, length - 1, POINTS)
    for t in range(length - 1, len(values)):
        w = values[t - length + 1 : t + 1]
        if np.sign(values[t] - values[t - BARS]) < 0:
            w = -w
        span = w.max() - w.min()
        if span == 0 or not np.isfinite(sigma[t]):
            continue
        shapes[t] = np.interp(grid, np.arange(length), (w - w.min()) / span)
        steps = np.abs(np.diff(w))
        peak_ago = length - 1 - int(np.argmax(w))
        trough_ago = length - 1 - int(np.argmin(w))
        extra[t] = (
            span / sigma[t],
            (w[-1] - w[0]) / steps.sum() if steps.sum() else 0.0,
            peak_ago / length,
            trough_ago / length,
            (w.max() - w[-1]) / sigma[t],
            int((np.diff(np.sign(np.diff(w))) != 0).sum()),
        )
    return shapes, extra


def stock_frame(path, frequency, length):
    cfg = SETTINGS[frequency]
    raw = read_prices(path, frequency).reset_index(drop=True)
    stamp = pd.to_datetime(raw.timestamp, utc=True)
    if frequency == "hourly":
        stamp = stamp.dt.tz_convert("America/New_York")
    day = stamp.dt.tz_localize(None).dt.normalize()
    close, high, low, open_ = (np.log(raw[c]) for c in ("close", "high", "low", "open"))
    ret = close.diff()
    sigma = ret.rolling(cfg["sigma"]).std()
    direction = np.sign(close - close.shift(BARS))
    span = (high - low).replace(0, np.nan)
    body = (close - open_) * direction
    upper = (high - np.maximum(close, open_)) / span
    lower = (np.minimum(close, open_) - low) / span
    # wicks are mirrored so "upper" always means the side the trend points to
    toward, away = np.where(direction > 0, upper, lower), np.where(direction > 0, lower, upper)
    shapes, extra = window_shape(close, length, sigma.to_numpy())
    frame = pd.DataFrame(
        {
            "date": day,
            "instrument": Path(path).stem,
            "range_5": (high - low).rolling(5).mean() / sigma,
            "range_20": (high - low).rolling(20).mean() / sigma,
            "last_range": span / sigma,
            "body_ratio": body / span,
            "wick_toward_trend": toward,
            "wick_away_trend": away,
            "gap": (open_ - close.shift(1)) * direction / sigma,
            "net_3": (close - close.shift(BARS)).abs() / sigma,
            "range_expansion": span / (high - low).rolling(20).mean(),
            "slot": stamp.dt.hour * 2 + (stamp.dt.minute >= 30)
            if frequency == "hourly"
            else day.dt.weekday,
        }
    )
    names = ["span_sigma", "efficiency", "peak_ago", "trough_ago", "off_high_sigma", "turns"]
    frame[names] = extra
    for i in range(POINTS):
        frame[f"p{i}"] = shapes[:, i]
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
    ok = (
        high.shift(-BARS).notna().to_numpy()
        & sigma.notna().to_numpy()
        & (direction != 0).to_numpy()
    )
    if frequency == "hourly":
        ok &= (day.shift(-BARS) == day).to_numpy()
    frame["retrace"] = np.where(ok, against_any.astype(float), np.nan)
    frame["reversal"] = np.where(ok, 1.0 - with_first, np.nan)
    return frame.dropna(subset=["range_20", "efficiency", "p0", "body_ratio", "retrace"])


def study(table, label, split):
    frame = table[table[label].notna()]
    slots = pd.get_dummies(frame.slot, prefix="slot").astype(float)
    frame = pd.concat([frame, slots], axis=1)
    train, test = frame[frame.date < split], frame[frame.date >= split]
    shape_cols = [f"p{i}" for i in range(POINTS)]
    desc_cols = [
        "span_sigma", "efficiency", "peak_ago", "trough_ago", "off_high_sigma", "turns",
        "body_ratio", "wick_toward_trend", "wick_away_trend", "gap", "net_3",
        "range_expansion", "last_range",
    ]  # fmt: skip
    vol_cols = ["range_5", "range_20", *slots.columns]
    base_train, base_test = train[label].mean(), test[label].mean()
    print(
        f"\n-- {label}: window {LAGS[label]} bars | train {len(train)} rate {base_train:.3f}"
        f" | test {len(test)} rate {base_test:.3f}"
    )
    # (a) shape clusters
    km = KMeans(n_clusters=30, n_init=3, random_state=1).fit(train[shape_cols])
    train_c, test_c = km.labels_, km.predict(test[shape_cols])
    rows = []
    for c in range(30):
        a, b = train[label][train_c == c], test[label][test_c == c]
        if len(a) >= 100 and len(b) >= 100:
            se = np.sqrt(base_test * (1 - base_test) / len(b))
            rows.append((c, len(a), a.mean() - base_train, len(b), b.mean() - base_test,
                         (b.mean() - base_test) / se))  # fmt: skip
    table_c = pd.DataFrame(
        rows, columns=["cluster", "n_train", "lift_train", "n_test", "lift_test", "z_test"]
    )
    corr = table_c.lift_train.corr(table_c.lift_test)
    print(f"  shape clusters: corr(train lift, test lift) = {corr:.2f}  (1 = shapes carry over)")
    best = table_c.reindex(table_c.lift_train.abs().sort_values(ascending=False).index).head(4)
    print(best.round(3).to_string(index=False))
    shape_means = {
        c: train.loc[train_c == c, shape_cols].mean().round(2).tolist() for c in best.cluster
    }
    for c, means in shape_means.items():
        print(f"    cluster {c} mean oriented shape (old->recent): {means}")
    # (b) interpretable characteristics: tree rules and boosted AUC vs volatility baseline
    columns = vol_cols + desc_cols
    tree = DecisionTreeClassifier(max_depth=3, min_samples_leaf=500, random_state=1)
    tree.fit(train[columns], train[label])
    print(
        f"  depth-3 rules (test AUC {roc_auc_score(test[label], tree.predict_proba(test[columns])[:, 1]):.3f}):"
    )
    print("    " + export_text(tree, feature_names=columns).replace("\n", "\n    "))
    for name, cols in (
        ("volatility only", vol_cols),
        ("vol + shape + candle", columns + shape_cols),
    ):
        model = HistGradientBoostingClassifier(max_depth=3, max_iter=200, learning_rate=0.04,
                                               l2_regularization=10.0, random_state=1)  # fmt: skip
        model.fit(train[cols], train[label])
        auc = roc_auc_score(test[label], model.predict_proba(test[cols])[:, 1])
        print(f"  boosted test AUC, {name}: {auc:.3f}")


def main(data_dir, frequency):
    paths = sorted(Path(data_dir).glob("*.csv"))
    for label, length in LAGS.items():
        table = pd.concat([stock_frame(p, frequency, length) for p in paths], ignore_index=True)
        print(f"\n===== {frequency}, {table.instrument.nunique()} stocks, {len(table)} rows")
        study(table, label, SPLIT[frequency])


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
