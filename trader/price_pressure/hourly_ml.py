"""Regularised learned models on wave, volatility and statistical states, by target.

Targets: next-hour direction, direction of large moves only, and next-hour large-move
(volatility) probability. All models are walk-forward and compared with a baseline.
"""

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import log_loss, roc_auc_score
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from .hybrid_miner import COLUMNS, build_dataset

FEATURES = [c for c in COLUMNS]


def design(table):
    hours = pd.get_dummies(table.session_hour, prefix="hour").astype(float)
    weekdays = pd.get_dummies(table.weekday, prefix="day").astype(float)
    base = table[FEATURES].astype(float)
    # Hour-specific interactions let each session hour weight the states differently.
    key = ["h_last", "w2_dir", "w4_dir", "w2_pullback", "w4_pullback", "stretch_20", "vol_burst"]
    interactions = pd.concat(
        [
            table[c].astype(float).mul(hours[h], axis=0).rename(f"{c}*{h}")
            for c in key
            for h in hours
        ],
        axis=1,
    )
    return pd.concat([base, hours, weekdays, interactions], axis=1)


def targets(table):
    sigma = table.groupby("instrument").target_return.transform(
        lambda s: s.shift(1).rolling(140).std()
    )
    return {
        "direction": (table.up, np.ones(len(table), dtype=bool)),
        "big_move_direction": (table.up, (table.target_return.abs() > sigma).to_numpy()),
        "big_move_probability": (
            (table.target_return.abs() > sigma).astype(int),
            sigma.notna().to_numpy(),
        ),
    }


def model(kind):
    if kind == "logit":
        return make_pipeline(StandardScaler(), LogisticRegression(C=0.01, max_iter=400))
    return HistGradientBoostingClassifier(
        max_depth=2, learning_rate=0.04, max_iter=150, l2_regularization=10.0, random_state=1
    )


def evaluate(table, features, label, mask, kind, first="2024-10-01"):
    rows = []
    for start in pd.date_range(first, table.date.max(), freq="3MS"):
        end = start + pd.DateOffset(months=3)
        before = (table.date < start - pd.Timedelta(days=7)) & mask
        test = (table.date >= start) & (table.date < end) & mask
        if test.sum() < 200 or before.sum() < 5000:
            continue
        fitted = model(kind).fit(features[before], label[before])
        part = table.loc[test, ["date", "session_hour"]].copy()
        part["y"] = label[test].to_numpy()
        part["p"] = fitted.predict_proba(features[test])[:, 1]
        part["base"] = float(label[before].mean())
        part["fold"] = str(start.date())
        rows.append(part)
    return pd.concat(rows, ignore_index=True)


def score(frame):
    y, p, base = frame.y.to_numpy(), frame.p.to_numpy(), frame.base.to_numpy()
    majority = float(base.mean() >= 0.5)
    result = {
        "rows": len(frame),
        "accuracy": float(((p > 0.5) == y).mean()),
        "majority_accuracy": float((y == majority).mean()),
        "auc": float(roc_auc_score(y, p)),
        "log_loss": float(log_loss(y, p)),
        "baseline_log_loss": float(log_loss(y, np.clip(base, 1e-6, 1 - 1e-6))),
    }
    for margin in (0.03, 0.05):
        confident = np.abs(p - 0.5) >= margin
        result[f"confident_{margin}"] = {
            "coverage": float(confident.mean()),
            "accuracy": float(((p > 0.5) == y)[confident].mean()) if confident.any() else None,
        }
    daily = (
        frame.assign(
            hit=((p > 0.5) == y).astype(float) - (y == majority).astype(float),
            loss=-np.log(np.where(y == 1, np.clip(base, 1e-6, 1), np.clip(1 - base, 1e-6, 1)))
            + np.log(np.where(y == 1, np.clip(p, 1e-6, 1), np.clip(1 - p, 1e-6, 1))),
        )
        .groupby("date")[["hit", "loss"]]
        .mean()
        .to_numpy()
    )
    rng = np.random.default_rng(3)
    samples = []
    for _ in range(400):
        starts = rng.integers(0, len(daily) - 4, size=(len(daily) + 4) // 5)
        picks = (starts[:, None] + np.arange(5)).ravel()[: len(daily)]
        samples.append(daily[picks].mean(axis=0))
    low, high = np.quantile(samples, [0.025, 0.975], axis=0)
    result["accuracy_gain"] = [float(daily[:, 0].mean()), float(low[0]), float(high[0])]
    result["log_loss_gain"] = [float(daily[:, 1].mean()), float(low[1]), float(high[1])]
    return result


def run(data_dir, output):
    table = build_dataset(sorted(Path(data_dir).glob("*.csv")))
    table = table.sort_values(["date", "instrument", "session_hour"]).reset_index(drop=True)
    features = design(table)
    report = {"rows": len(table), "features": int(features.shape[1]), "results": {}}
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    for name, (label, mask) in targets(table).items():
        mask = np.asarray(mask) & label.notna().to_numpy()
        for kind in ("logit", "boosted"):
            frame = evaluate(table, features, label, mask, kind)
            frame.to_csv(output / f"predictions_{name}_{kind}.csv", index=False)
            report["results"][f"{name}/{kind}"] = score(frame) | {
                "by_hour": {
                    int(hour): {
                        key: value
                        for key, value in score(group).items()
                        if key in ("rows", "accuracy", "majority_accuracy", "auc")
                    }
                    for hour, group in frame.groupby("session_hour")
                }
            }
    (output / "report.json").write_text(json.dumps(report, indent=2, allow_nan=False))
    return report


if __name__ == "__main__":
    print(json.dumps(run(sys.argv[1], sys.argv[2]), indent=2))
