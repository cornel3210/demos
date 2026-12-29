"""Hypothesis-driven Monday up/down study using only completed OHLC bars.

Each feature block encodes one economic explanation of price movement. Blocks are
compared in walk-forward tests so that no explanation is credited without evidence.
"""

import json
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import log_loss, roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from .data import read_prices

HYPOTHESES = {
    "momentum": [
        "mom_20",
        "mom_60",
        "mom_120",
        "mom_250",
    ],
    "reversal": [
        "mom_5",
        "prior_day_return",
        "same_weekday_last",
        "same_weekday_mean4",
    ],
    "stretch": [
        "dist_ma20",
        "dist_ma50",
        "ma20_slope",
        "drawdown_252",
        "range_position_20",
        "prior_close_location",
    ],
    "volatility": [
        "vol_ratio_5_60",
        "vol_percentile",
        "prior_range_atr",
    ],
    "market": [
        "mkt_mom_5",
        "mkt_mom_20",
        "mkt_mom_60",
        "mkt_prior_day",
        "mkt_vol_ratio",
        "rel_mom_20",
        "rel_mom_60",
    ],
    "calendar": [
        "turn_of_month",
        "month_end_week",
        "opex_release",
        "holiday_gap",
        "quarter_end_month",
    ],
    # Lure-and-trap: smooth run-ups that invite followers, and rejected breakouts.
    "lure": [
        "efficiency_10",
        "efficiency_20",
        "up_fraction_10",
        "near_high_20",
        "failed_breakout_5",
        "failed_breakdown_5",
        "max_pullback_10",
    ],
    # Shakeout: sharp drops inside an intact trend, and how far they have recovered.
    "shakeout": [
        "worst_drop_3d_10",
        "drop_depth_20",
        "recovery_fraction",
        "trend_intact",
        "days_since_low_10",
    ],
    # Wave: alternating fast and slow legs of three bars.
    "wave": [
        "leg_last",
        "leg_prev",
        "leg_prev2",
        "leg_alternates",
        "leg_speed_ratio",
        "retracement_10",
    ],
}
ALL = [name for names in HYPOTHESES.values() for name in names]


def stock_features(raw):
    frame = raw.copy()
    dates = pd.to_datetime(frame.timestamp, utc=True).dt.tz_localize(None).dt.normalize()
    close = frame.close
    returns = np.log(close).diff()
    vol5, vol20, vol60 = (returns.rolling(n).std() for n in (5, 20, 60))
    atr = (
        pd.concat(
            [
                frame.high - frame.low,
                (frame.high - close.shift()).abs(),
                (frame.low - close.shift()).abs(),
            ],
            axis=1,
        )
        .max(axis=1)
        .rolling(14)
        .mean()
    )
    out = pd.DataFrame({"date": dates, "weekday": dates.dt.weekday})
    # Every field below is computed through the prior bar, then moved to the target bar.
    known = pd.DataFrame(index=frame.index)
    for n in (5, 20, 60, 120, 250):
        known[f"mom_{n}"] = np.log(close / close.shift(n)) / (vol60 * np.sqrt(n))
    known["prior_day_return"] = returns / vol20
    ma20, ma50 = close.rolling(20).mean(), close.rolling(50).mean()
    known["dist_ma20"] = (close - ma20) / atr
    known["dist_ma50"] = (close - ma50) / atr
    known["ma20_slope"] = (ma20 - ma20.shift(5)) / atr
    known["drawdown_252"] = np.log(close / close.rolling(252).max()) / vol60
    low20, high20 = frame.low.rolling(20).min(), frame.high.rolling(20).max()
    known["range_position_20"] = (close - low20) / (high20 - low20).clip(lower=1e-9)
    known["prior_close_location"] = (close - frame.low) / (frame.high - frame.low).clip(lower=1e-9)
    known["vol_ratio_5_60"] = np.log(vol5 / vol60)
    known["vol_percentile"] = vol20.rolling(250).rank(pct=True)
    known["prior_range_atr"] = (frame.high - frame.low) / atr
    for n in (10, 20):
        known[f"efficiency_{n}"] = (close - close.shift(n)) / close.diff().abs().rolling(n).sum()
    known["up_fraction_10"] = (returns > 0).astype(float).rolling(10).mean()
    known["near_high_20"] = (close - high20) / atr
    level_high = frame.high.rolling(20).max().shift(1)
    level_low = frame.low.rolling(20).min().shift(1)
    failed_up = ((frame.high > level_high) & (close < level_high)).astype(float)
    failed_down = ((frame.low < level_low) & (close > level_low)).astype(float)
    known["failed_breakout_5"] = failed_up.rolling(5).max()
    known["failed_breakdown_5"] = failed_down.rolling(5).max()
    known["max_pullback_10"] = (
        (close.rolling(10).max() - close.rolling(10).min()) / atr * np.sign(close - close.shift(10))
    )
    drop_3d = (close - close.shift(3)) / atr
    known["worst_drop_3d_10"] = drop_3d.rolling(10).min()
    known["drop_depth_20"] = (frame.low.rolling(10).min() - frame.high.rolling(20).max()) / atr
    swing_low = frame.low.rolling(10).min()
    swing_high = frame.high.rolling(20).max()
    known["recovery_fraction"] = (close - swing_low) / (swing_high - swing_low).clip(lower=1e-9)
    known["trend_intact"] = ((close > ma50) & (close > close.rolling(200).mean())).astype(float)
    known["days_since_low_10"] = frame.low.rolling(10).apply(np.argmin, raw=True)
    known["leg_last"] = drop_3d
    known["leg_prev"] = drop_3d.shift(3)
    known["leg_prev2"] = drop_3d.shift(6)
    known["leg_alternates"] = (np.sign(drop_3d) != np.sign(drop_3d.shift(3))).astype(float)
    known["leg_speed_ratio"] = np.log((drop_3d.abs() + 0.1) / (drop_3d.shift(3).abs() + 0.1))
    move10 = close - close.shift(10)
    known["retracement_10"] = ((close - close.shift(3)) / move10.replace(0, np.nan)).clip(-3, 3)
    shifted = known.shift(1)
    out = pd.concat([out, shifted], axis=1)
    out["target_return"] = returns
    out["target_scale"] = vol20.shift(1)
    previous = out.groupby("weekday").target_return.shift(1)
    out["same_weekday_last"] = previous / out.target_scale
    out["same_weekday_mean4"] = (
        out.groupby("weekday").target_return.transform(lambda s: s.shift(1).rolling(4).mean())
        / out.target_scale
    )
    prior_date = dates.shift(1)
    out["turn_of_month"] = ((dates.dt.day <= 3) | (dates.dt.day >= 28)).astype(float)
    out["month_end_week"] = (dates.dt.day >= 25).astype(float)
    out["opex_release"] = ((prior_date.dt.weekday == 4) & prior_date.dt.day.between(15, 21)).astype(
        float
    )
    out["holiday_gap"] = ((dates - prior_date).dt.days > 3).astype(float)
    out["quarter_end_month"] = dates.dt.month.isin([3, 6, 9, 12]).astype(float)
    return out


def build_dataset(paths):
    frames = []
    for path in paths:
        frame = stock_features(read_prices(path, "daily"))
        frame.insert(0, "instrument", path.stem)
        frames.append(frame)
    table = pd.concat(frames, ignore_index=True)
    market = table.groupby("date")[
        ["mom_5", "mom_20", "mom_60", "prior_day_return", "vol_ratio_5_60"]
    ].transform("mean")
    table["mkt_mom_5"] = market.mom_5
    table["mkt_mom_20"] = market.mom_20
    table["mkt_mom_60"] = market.mom_60
    table["mkt_prior_day"] = market.prior_day_return
    table["mkt_vol_ratio"] = market.vol_ratio_5_60
    table["rel_mom_20"] = table.mom_20 - market.mom_20
    table["rel_mom_60"] = table.mom_60 - market.mom_60
    table["up"] = (table.target_return > 0).astype(int)
    median = table.groupby("date").target_return.transform("median")
    table["relative_up"] = (table.target_return > median).astype(int)
    table = table.dropna(subset=[*ALL, "target_return"]).reset_index(drop=True)
    return table[table.target_return != 0].reset_index(drop=True)


def make_model(kind):
    if kind == "logit":
        return make_pipeline(
            StandardScaler(), LogisticRegression(C=0.05, max_iter=500, class_weight=None)
        )
    return HistGradientBoostingClassifier(
        max_depth=2, learning_rate=0.04, max_iter=120, l2_regularization=5.0, random_state=42
    )


def folds(dates, first="2020-01-01"):
    starts = pd.date_range(first, dates.max(), freq="6MS")
    return [(start, start + pd.DateOffset(months=6)) for start in starts]


def evaluate(table, target, models, train_scope):
    records = []
    for start, end in folds(table.date):
        train_mask = table.date < start - pd.Timedelta(days=7)
        if train_scope == "monday":
            train_mask &= table.weekday == 0
        test = table[(table.date >= start) & (table.date < end) & (table.weekday == 0)]
        train = table[train_mask]
        if len(test) < 20 or len(train) < 500:
            continue
        base = float(train[target].mean())
        part = test[["instrument", "date", target]].copy()
        part["fold"] = str(start.date())
        part["baseline"] = base
        for name, (kind, columns) in models.items():
            model = make_model(kind).fit(train[columns], train[target])
            part[name] = model.predict_proba(test[columns])[:, 1]
        records.append(part)
    return pd.concat(records, ignore_index=True)


def block_bootstrap(frame, column, target, seed=42, draws=500):
    majority = float(frame.baseline.mean() >= 0.5)
    grouped = (
        pd.DataFrame(
            {
                "accuracy": ((frame[column] > 0.5) == frame[target]).astype(float)
                - (majority == frame[target]).astype(float),
                "loss": -np.log(
                    np.where(frame[target] == 1, frame.baseline, 1 - frame.baseline).clip(1e-9)
                )
                + np.log(np.where(frame[target] == 1, frame[column], 1 - frame[column]).clip(1e-9)),
                "date": frame.date,
            }
        )
        .groupby("date")
        .mean()
    )
    values = grouped.to_numpy()
    rng = np.random.default_rng(seed)
    samples = []
    for _ in range(draws):
        starts = rng.integers(0, len(values) - 3, size=(len(values) + 3) // 4)
        indices = (starts[:, None] + np.arange(4)).ravel()[: len(values)]
        samples.append(values[indices].mean(axis=0))
    lower, upper = np.quantile(samples, [0.025, 0.975], axis=0)
    return {
        "accuracy_gain": [float(values[:, 0].mean()), float(lower[0]), float(upper[0])],
        "log_loss_gain": [float(values[:, 1].mean()), float(lower[1]), float(upper[1])],
        "mondays": len(values),
    }


def summarize(predictions, target, models):
    rows = {}
    for name in models:
        probability = predictions[name].to_numpy()
        actual = predictions[target].to_numpy()
        confident = (probability >= 0.58) | (probability <= 0.42)
        fold_accuracy = (
            predictions.assign(hit=(probability > 0.5) == actual).groupby("fold").hit.mean()
        )
        rows[name] = {
            "accuracy": float(((probability > 0.5) == actual).mean()),
            "baseline_accuracy": float(max(actual.mean(), 1 - actual.mean())),
            "auc": float(roc_auc_score(actual, probability)),
            "log_loss": float(log_loss(actual, probability)),
            "baseline_log_loss": float(log_loss(actual, predictions.baseline)),
            "confident_coverage": float(confident.mean()),
            "confident_accuracy": float(((probability > 0.5) == actual)[confident].mean())
            if confident.any()
            else None,
            "folds_beating_chance": int((fold_accuracy > 0.5).sum()),
            "folds": len(fold_accuracy),
            "uncertainty": block_bootstrap(predictions, name, target),
        }
    return rows


def run(data_dir, output):
    table = build_dataset(sorted(Path(data_dir).glob("*.csv")))
    models = {name: ("logit", columns) for name, columns in HYPOTHESES.items()}
    models["all_logit"] = ("logit", ALL)
    models["all_boosted"] = ("boosted", ALL)
    manipulation = [*HYPOTHESES["lure"], *HYPOTHESES["shakeout"], *HYPOTHESES["wave"]]
    models["manip_logit"] = ("logit", manipulation)
    models["manip_boosted"] = ("boosted", manipulation)
    report = {
        "rows": len(table),
        "mondays": int(table[table.weekday == 0].date.nunique()),
        "first_test": "2020-01-01",
        "hypotheses": HYPOTHESES,
        "results": {},
    }
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    for target in ("up", "relative_up"):
        for scope in ("monday", "all_days"):
            predictions = evaluate(table, target, models, scope)
            predictions.to_csv(output / f"predictions_{target}_{scope}.csv", index=False)
            report["results"][f"{target}/{scope}"] = summarize(predictions, target, models)
    monday = table[table.weekday == 0]
    final = make_model("logit").fit(monday[ALL], monday["up"])
    coefficients = final[-1].coef_[0]
    report["final_monday_up_standardized_coefficients"] = dict(
        sorted(zip(ALL, coefficients.tolist()), key=lambda item: -abs(item[1]))
    )
    (output / "report.json").write_text(json.dumps(report, indent=2, allow_nan=False))
    return report


if __name__ == "__main__":
    import sys

    print(json.dumps(run(sys.argv[1], sys.argv[2]), indent=2))
