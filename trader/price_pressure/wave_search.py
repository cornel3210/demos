"""Predeclared search for wave-theory directional signals on a wide stock universe.

Grid: zigzag scale sets x volatility windows x tree depth x two targets (raw next-hour direction
and direction relative to the same-hour cross-section). Configurations are ranked on search
folds only. The single best configuration is then scored once on untouched holdout folds.
"""

import json
import sys
from itertools import product
from pathlib import Path

import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier

from .data import read_prices
from .hybrid_miner import STAT_COLUMNS, stat_states
from .volatility import SECTOR_OF, block_bootstrap_gain, summarize
from .wave_miner import wave_states

SCALE_SETS = {"fine": (1.0, 2.0, 4.0), "base": (2.0, 4.0, 8.0), "wide": (1.5, 3.0, 6.0, 12.0)}
WINDOWS = (70, 140, 280)
CONFIGS = [("base", 140), ("fine", 140), ("wide", 140), ("base", 70), ("base", 280)]
DEPTHS = (2, 3, 4)
TARGETS = ("direction", "relative_direction")
SEARCH_FIRST = "2024-10-01"
HOLDOUT_FIRST = "2026-04-01"


def feature_names(scales):
    wave = [
        column
        for scale in scales
        for column in [
            f"w{scale:g}".replace(".", "p") + suffix
            for suffix in (
                "_dir",
                "_progress",
                "_speed",
                "_pullback",
                "_stall",
                "_size_pct",
                "_dur_pct",
                "_amp_trend",
                "_asym",
                "_rhythm",
            )
        ]
    ]
    return [*wave, "wave_align", "h_last", *STAT_COLUMNS, "session_hour", "weekday"]


def build(paths, scales, window):
    frames = []
    for path in paths:
        raw = read_prices(path, "hourly")
        frame = wave_states(raw, scales, window)
        frame = pd.concat([frame, stat_states(raw, frame)], axis=1)
        frame.insert(0, "instrument", path.stem)
        frames.append(frame)
    columns = feature_names(scales)
    table = pd.concat(frames, ignore_index=True)
    table = table.dropna(subset=[*columns, "target_return"])
    table = table[table.target_return != 0].reset_index(drop=True)
    table[columns] = table[columns].astype(int)
    table["sector"] = table.instrument.map(SECTOR_OF).fillna("other")
    table["up"] = (table.target_return > 0).astype(int)
    cross = table.groupby("timestamp").target_return.transform("mean")
    table["relative_up"] = (table.target_return - cross > 0).astype(int)
    return table.sort_values(["date", "instrument", "session_hour"]).reset_index(drop=True), columns


def folds(table, first, last=None):
    stops = pd.Timestamp(last) if last else table.date.max() + pd.Timedelta(days=1)
    return [
        start
        for start in pd.date_range(first, stops, freq="3MS", inclusive="left")
        if (table.date >= start).any()
    ]


def walk(table, columns, label, depth, starts):
    parts = []
    for start in starts:
        end = start + pd.DateOffset(months=3)
        before = table.date < start - pd.Timedelta(days=7)
        test = (table.date >= start) & (table.date < end)
        if test.sum() < 500 or before.sum() < 20000:
            continue
        model = HistGradientBoostingClassifier(
            max_depth=depth,
            learning_rate=0.04,
            max_iter=150,
            l2_regularization=10.0,
            min_samples_leaf=400,
            random_state=1,
        ).fit(table.loc[before, columns], table.loc[before, label])
        part = table.loc[test, ["date", "instrument", "sector", "session_hour"]].copy()
        part["y"] = table.loc[test, label].to_numpy()
        part["p"] = model.predict_proba(table.loc[test, columns])[:, 1]
        part["base"] = float(table.loc[before, label].mean())
        parts.append(part)
    return pd.concat(parts, ignore_index=True)


def score(frame):
    base = frame.assign(p=frame.base)
    majority = float(frame.base.mean() >= 0.5)
    return summarize(frame) | {
        "accuracy": float(((frame.p > 0.5) == frame.y).mean()),
        "majority_accuracy": float((frame.y == majority).mean()),
        "log_loss_gain": block_bootstrap_gain(frame, base),
        "confident_top_decile_accuracy": confident_accuracy(frame),
    }


def confident_accuracy(frame):
    edge = (frame.p - 0.5).abs()
    top = edge >= edge.quantile(0.9)
    return {
        "rows": int(top.sum()),
        "accuracy": float(((frame.p > 0.5) == frame.y)[top].mean()),
        "base_accuracy_same_rows": float(max(frame.y[top].mean(), 1 - frame.y[top].mean())),
    }


def run(data_dir, output):
    paths = sorted(Path(data_dir).glob("*.csv"))
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    tables = {}
    search = []
    for scale_name, window in CONFIGS:
        table, columns = build(paths, SCALE_SETS[scale_name], window)
        tables[(scale_name, window)] = (table, columns)
        starts = folds(table, SEARCH_FIRST, HOLDOUT_FIRST)
        for depth, target in product(DEPTHS, TARGETS):
            label = "up" if target == "direction" else "relative_up"
            frame = walk(table, columns, label, depth, starts)
            result = score(frame)
            search.append(
                {"scales": scale_name, "window": window, "depth": depth, "target": target} | result
            )
            print(
                scale_name,
                window,
                depth,
                target,
                round(result["auc"], 4),
                [round(x, 5) for x in result["log_loss_gain"]],
                flush=True,
            )
    best = {
        target: max(
            (row for row in search if row["target"] == target),
            key=lambda row: row["log_loss_gain"][0],
        )
        for target in TARGETS
    }
    holdout = {}
    for target, row in best.items():
        table, columns = tables[(row["scales"], row["window"])]
        label = "up" if target == "direction" else "relative_up"
        frame = walk(table, columns, label, row["depth"], folds(table, HOLDOUT_FIRST))
        frame.to_csv(output / f"holdout_{target}.csv", index=False)
        holdout[target] = {
            "chosen": {k: row[k] for k in ("scales", "window", "depth")},
            "search_log_loss_gain": row["log_loss_gain"],
            "holdout": score(frame),
            "holdout_by_sector": {
                sector: {k: v for k, v in score(group).items() if k in ("rows", "auc", "accuracy")}
                for sector, group in frame.groupby("sector")
            },
        }
    report = {
        "instruments": len(paths),
        "search_folds_from": SEARCH_FIRST,
        "holdout_from": HOLDOUT_FIRST,
        "configurations_tried": len(search),
        "search": search,
        "best_on_search_then_holdout": holdout,
    }
    (output / "report.json").write_text(json.dumps(report, indent=2, allow_nan=False))
    return report


if __name__ == "__main__":
    print(json.dumps(run(sys.argv[1], sys.argv[2])["best_on_search_then_holdout"], indent=2))
