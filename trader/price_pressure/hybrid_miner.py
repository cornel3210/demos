"""Next-hour direction from waves plus volatility and statistical states, per session hour.

Every state is computed from bars up to the prior bar and then discretised, so the
miner sees qualitative regimes (quiet, trending, stretched, ...) instead of raw values.
"""

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

from .context_miner import mine_rules, summarize, walk_forward
from .data import read_prices
from .wave_miner import COLUMNS as WAVE_AND_BASE
from .wave_miner import WAVE_COLUMNS, wave_states

STAT_COLUMNS = [
    "vol_burst",
    "vol_regime",
    "bar_range",
    "hour_range",
    "run_length",
    "stretch_20",
    "autocorr_40",
    "efficiency_10",
    "close_location",
    "day_range_position",
]
COLUMNS = [*WAVE_AND_BASE, *STAT_COLUMNS]
ANCHOR = [*WAVE_COLUMNS, *STAT_COLUMNS]


def three_state(values, low, high):
    return np.select([values < low, values > high], [-1.0, 1.0], 0.0)


def stat_states(raw, frame):
    close, high, low = raw.close, raw.high, raw.low
    returns = np.log(close).diff()
    sigma140 = returns.rolling(140).std()
    bar_range = (high - low) / close
    atr = bar_range.rolling(14).mean()
    states = pd.DataFrame(index=frame.index)
    states["vol_burst"] = three_state(returns.abs().rolling(3).mean() / (0.8 * sigma140), 0.6, 1.4)
    states["vol_regime"] = three_state(returns.rolling(35).std() / sigma140, 0.8, 1.25)
    states["bar_range"] = three_state(bar_range / atr, 0.6, 1.4)
    hour_mean = bar_range.groupby(frame.session_hour).transform(
        lambda s: s.shift(1).rolling(20).mean()
    )
    states["hour_range"] = three_state(bar_range / hour_mean, 0.7, 1.3)
    sign = np.sign(returns).fillna(0)
    run = sign.groupby((sign != sign.shift()).cumsum()).cumcount() + 1
    states["run_length"] = (sign * run.clip(upper=3)).astype(float)
    mean20, std20 = close.rolling(20).mean(), close.rolling(20).std()
    states["stretch_20"] = three_state((close - mean20) / std20, -1.0, 1.0)
    previous = returns.shift(1)
    states["autocorr_40"] = three_state(returns.rolling(40).corr(previous), -0.1, 0.1)
    path = returns.abs().rolling(10).sum()
    states["efficiency_10"] = three_state(np.log(close / close.shift(10)).abs() / path, 0.25, 0.6)
    states["close_location"] = three_state(
        (close - low) / (high - low).clip(lower=1e-9), 0.33, 0.67
    )
    day_high = high.groupby(frame.date).cummax()
    day_low = low.groupby(frame.date).cummin()
    position = (close - day_low) / (day_high - day_low).clip(lower=1e-9)
    states["day_range_position"] = three_state(position, 0.25, 0.75).astype(float)
    states = states.where(sigma140.notna() & hour_mean.notna() & mean20.notna())
    return states.shift(1)


def build_dataset(paths):
    frames = []
    for path in paths:
        raw = read_prices(path, "hourly")
        frame = wave_states(raw)
        frame = pd.concat([frame, stat_states(raw, frame)], axis=1)
        frame.insert(0, "instrument", path.stem)
        frames.append(frame)
    table = pd.concat(frames, ignore_index=True)
    table = table.dropna(subset=[*COLUMNS, "session_hour", "target_return"])
    table = table[(table.target_return != 0) & (table.w2_dir != 0) & (table.w8_dir != 0)]
    table = table.reset_index(drop=True)
    table["up"] = (table.target_return > 0).astype(int)
    table[[*COLUMNS, "session_hour"]] = table[[*COLUMNS, "session_hour"]].astype(int)
    return table


def run(data_dir, output):
    table = build_dataset(sorted(Path(data_dir).glob("*.csv")))
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    options = {"columns": COLUMNS, "anchor": ANCHOR}
    predictions, rule_counts = walk_forward(table, **options)
    predictions.to_csv(output / "predictions.csv", index=False)
    null_predictions, null_counts = walk_forward(table, shuffle_seed=7, **options)
    report = {
        "rows": len(table),
        "columns": COLUMNS,
        "real": summarize(predictions),
        "real_by_session_hour": {
            int(hour): summarize(group) for hour, group in predictions.groupby("session_hour")
        },
        "real_rules_per_fold": rule_counts,
        "label_shuffled_control": summarize(null_predictions),
        "shuffled_rules_per_fold": null_counts,
        "final_rules_by_hour": {},
    }
    for hour, group in table.groupby("session_hour"):
        _base, rules = mine_rules(group, min_events=80, columns=COLUMNS, anchor=ANCHOR)
        keep = ["combo", "n", "rate", "p_value", *[c for c in COLUMNS if c in rules]]
        report["final_rules_by_hour"][int(hour)] = (
            [
                {key: value for key, value in row.items() if pd.notna(value)}
                for row in rules.sort_values("p_value").head(5)[keep].to_dict("records")
            ]
            if len(rules)
            else []
        )
    (output / "report.json").write_text(json.dumps(report, indent=2, default=str, allow_nan=False))
    return report


if __name__ == "__main__":
    print(json.dumps(run(sys.argv[1], sys.argv[2]), indent=2, default=str))
