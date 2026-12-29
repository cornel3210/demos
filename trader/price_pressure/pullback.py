"""Pullback model: after the current short wave, will price retrace 1 sigma within 3 hours, and
will it extend 1 sigma with the wave before it retraces?

The wave direction is the zigzag direction at the decision time (w2_dir). Labels use the next
three hourly bars of the same session, measured from the last completed close, with sigma the
trailing 140-bar standard deviation of one-bar returns. Features use completed bars only.
"""

import json
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression

from .data import read_prices
from .hourly_ml import design
from .hybrid_miner import COLUMNS, stat_states
from .volatility import SECTOR_OF, block_bootstrap_gain, make_model, summarize
from .wave_miner import wave_states

BARS = 3
THRESHOLD = 1.0
SIGMA_WINDOW = 140
BASELINE = ["bar_range", "hour_range", "vol_burst", "vol_regime"]


def forward_labels(raw, frame):
    close = np.log(raw.close.reset_index(drop=True))
    high = np.log(raw.high.reset_index(drop=True))
    low = np.log(raw.low.reset_index(drop=True))
    sigma = close.diff().shift(1).rolling(SIGMA_WINDOW).std()
    reference = close.shift(1)
    direction = frame.w2_dir.to_numpy()
    same_day = frame.date.shift(-(BARS - 1)).eq(frame.date).to_numpy()
    with_first = np.full(len(frame), np.nan)
    against_any = np.zeros(len(frame), dtype=bool)
    undecided = np.ones(len(frame), dtype=bool)
    for k in range(BARS):
        up = ((high.shift(-k) - reference) / sigma).to_numpy()
        down = ((reference - low.shift(-k)) / sigma).to_numpy()
        with_hit = np.where(direction > 0, up, down) >= THRESHOLD
        against_hit = np.where(direction > 0, down, up) >= THRESHOLD
        against_any |= against_hit
        decided = undecided & (with_hit | against_hit)
        # a bar touching both sides cannot be ordered, so it stays unlabelled
        with_first[decided & with_hit & ~against_hit] = 1.0
        with_first[decided & against_hit & ~with_hit] = 0.0
        undecided &= ~decided
    valid = same_day & sigma.notna().to_numpy() & (direction != 0)
    result = pd.DataFrame(
        {"retrace": against_any.astype(float), "extend_first": with_first}, index=frame.index
    )
    result[~valid] = np.nan
    return result


def build_table(data_dir):
    frames = []
    for path in sorted(Path(data_dir).glob("*.csv")):
        raw = read_prices(path, "hourly")
        frame = wave_states(raw)
        frame = pd.concat([frame, stat_states(raw, frame)], axis=1)
        frame = pd.concat([frame, forward_labels(raw, frame)], axis=1)
        frame.insert(0, "instrument", path.stem)
        frames.append(frame)
    table = pd.concat(frames, ignore_index=True)
    table = table.dropna(subset=[*COLUMNS, "session_hour", "target_return", "retrace"])
    table = table[(table.w2_dir != 0) & (table.w8_dir != 0)].reset_index(drop=True)
    table["up"] = 0
    table[[*COLUMNS, "session_hour"]] = table[[*COLUMNS, "session_hour"]].astype(int)
    table["sector"] = table.instrument.map(SECTOR_OF).fillna("other")
    return table.sort_values(["date", "instrument", "session_hour"]).reset_index(drop=True)


def baseline_design(table):
    hours = pd.get_dummies(table.session_hour, prefix="hour").astype(float)
    return pd.concat([hours, table[BASELINE].astype(float)], axis=1)


def fit_fold(table, features, baseline, label, usable, start, kind):
    end = start + pd.DateOffset(months=3)
    before = (table.date < start - pd.Timedelta(days=7)) & usable
    test = (table.date >= start) & (table.date < end) & usable
    if test.sum() < 200 or before.sum() < 5000:
        return None
    if kind == "baseline":
        columns = baseline.columns
        mean, spread = baseline[before].mean(), baseline[before].std().replace(0, 1)
        scaled = (baseline - mean) / spread
        fitted = LogisticRegression(C=1.0, max_iter=300).fit(scaled[before], label[before])
        p = fitted.predict_proba(scaled.loc[test, columns])[:, 1]
    else:
        fitted = make_model().fit(features[before], label[before])
        p = fitted.predict_proba(features[test])[:, 1]
    part = table.loc[test, ["date", "instrument", "sector", "session_hour"]].copy()
    part["y"] = label[test].astype(int).to_numpy()
    part["p"] = p
    part["base"] = float(label[before].mean())
    return part


def evaluate(data_dir, output, first="2024-10-01"):
    table = build_table(data_dir)
    features, baseline = design(table), baseline_design(table)
    report = {"instruments": int(table.instrument.nunique()), "rows": len(table)}
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    for target in ("retrace", "extend_first"):
        usable = table[target].notna()
        label = table[target].fillna(0)
        results = {}
        for kind in ("boosted", "baseline"):
            parts = [
                fit_fold(table, features, baseline, label, usable, start, kind)
                for start in pd.date_range(first, table.date.max(), freq="3MS")
            ]
            results[kind] = pd.concat([p for p in parts if p is not None], ignore_index=True)
        boosted, baseline_frame = results["boosted"], results["baseline"]
        boosted.to_csv(output / f"predictions_{target}.csv", index=False)
        report[target] = {
            "boosted": summarize(boosted),
            "hour_and_volatility_baseline": summarize(baseline_frame),
            "log_loss_gain_over_baseline": block_bootstrap_gain(boosted, baseline_frame),
            "by_session_hour": {
                int(h) + 1: summarize(g) for h, g in boosted.groupby("session_hour")
            },
        }
    (output / "report.json").write_text(json.dumps(report, indent=2, allow_nan=False))
    return report
