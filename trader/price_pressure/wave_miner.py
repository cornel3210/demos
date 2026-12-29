"""Next-hour direction from multi-resolution wave structure, mined per session hour.

A causal zigzag at three reversal sizes (2, 4 and 8 hourly standard deviations) gives
small, medium and large waves. A swing is confirmed only after price reverses by the
threshold, and every context is shifted so the target bar is never used.
"""

import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

from .context_miner import mine_rules, stock_contexts, summarize, walk_forward
from .data import read_prices

SCALES = (2.0, 4.0, 8.0)
WAVE_COLUMNS = [
    f"w{int(scale)}_{part}"
    for scale in SCALES
    for part in (
        "dir",
        "progress",
        "speed",
        "pullback",
        "stall",
        "size_pct",
        "dur_pct",
        "amp_trend",
        "asym",
        "rhythm",
    )
] + ["wave_align"]
EXTRA_COLUMNS = ["h_last", "weekday"]
COLUMNS = [*WAVE_COLUMNS, *EXTRA_COLUMNS]


def zigzag(log_close, threshold):
    size = len(log_close)
    direction = np.zeros(size)
    names = (
        "cur_size",
        "cur_bars",
        "prev_size",
        "prev_bars",
        "pullback",
        "since_extreme",
        "size_pct",
        "dur_pct",
        "amp_ratio",
        "asymmetry",
        "regularity",
    )
    out = {name: np.full(size, np.nan) for name in names}
    legs = []
    pivot = log_close[0]
    pivot_i = 0
    extreme, extreme_i, trend = pivot, 0, 0
    last_size, last_bars = np.nan, np.nan
    for t in range(size):
        price, limit = log_close[t], threshold[t]
        if np.isnan(limit):
            continue
        if trend == 0:
            if price - pivot >= limit:
                trend, extreme, extreme_i = 1, price, t
            elif pivot - price >= limit:
                trend, extreme, extreme_i = -1, price, t
        else:
            reversed_leg = (trend == 1 and extreme - price >= limit) or (
                trend == -1 and price - extreme >= limit
            )
            if reversed_leg:
                last_size, last_bars = abs(extreme - pivot), max(extreme_i - pivot_i, 1)
                legs.append((last_size, last_bars, trend))
                pivot, pivot_i = extreme, extreme_i
                trend, extreme, extreme_i = -trend, price, t
            elif (trend == 1 and price > extreme) or (trend == -1 and price < extreme):
                extreme, extreme_i = price, t
        direction[t] = trend
        current_size, current_bars = abs(price - pivot), max(t - pivot_i, 1)
        out["cur_size"][t], out["cur_bars"][t] = current_size, current_bars
        out["prev_size"][t], out["prev_bars"][t] = last_size, last_bars
        out["pullback"][t] = abs(price - extreme) / limit
        out["since_extreme"][t] = t - extreme_i
        if len(legs) >= 6:
            recent = legs[-12:]
            sizes = np.array([leg[0] for leg in recent])
            bars = np.array([leg[1] for leg in recent])
            out["size_pct"][t] = (sizes < current_size).mean()
            out["dur_pct"][t] = (bars < current_bars).mean()
            out["amp_ratio"][t] = sizes[-3:].mean() / max(sizes[-6:-3].mean(), 1e-12)
            up = [leg[0] for leg in recent if leg[2] == 1][-3:]
            down = [leg[0] for leg in recent if leg[2] == -1][-3:]
            if up and down:
                out["asymmetry"][t] = np.mean(up) / max(np.mean(down), 1e-12)
            out["regularity"][t] = bars[-6:].std() / max(bars[-6:].mean(), 1e-12)
    return direction, out


def wave_states(raw, scales=SCALES, window=140):
    frame = stock_contexts(raw)
    close = raw.close.reset_index(drop=True)
    log_close = np.log(close.to_numpy())
    sigma = np.log(close).diff().rolling(window).std().to_numpy()

    def lagged(values, valid):
        return pd.Series(values.astype(float)).where(valid).shift(1).to_numpy()

    def bins(values, edges):
        return lagged(np.digitize(values, edges) - len(edges) // 2, ~np.isnan(values))

    for scale in scales:
        direction, m = zigzag(log_close, scale * sigma)
        progress = m["cur_size"] / m["prev_size"]
        speed = (m["cur_size"] / m["cur_bars"]) / (m["prev_size"] / m["prev_bars"])
        key = f"w{scale:g}".replace(".", "p")
        frame[f"{key}_dir"] = pd.Series(direction).shift(1).to_numpy()
        frame[f"{key}_progress"] = lagged(
            np.select([progress < 0.382, progress < 0.618, progress < 1.0], [0, 1, 2], 3),
            ~np.isnan(progress),
        )
        frame[f"{key}_speed"] = lagged(
            np.select([speed < 0.7, speed > 1.4], [-1, 1], 0), ~np.isnan(speed)
        )
        frame[f"{key}_pullback"] = lagged(
            np.select([m["pullback"] < 0.25, m["pullback"] < 0.6], [0, 1], 2),
            ~np.isnan(m["pullback"]),
        )
        since = m["since_extreme"]
        frame[f"{key}_stall"] = lagged(
            np.select([since < 1, since < 3], [0, 1], 2), ~np.isnan(since)
        )
        frame[f"{key}_size_pct"] = bins(m["size_pct"], [0.3, 0.7])
        frame[f"{key}_dur_pct"] = bins(m["dur_pct"], [0.3, 0.7])
        frame[f"{key}_amp_trend"] = bins(m["amp_ratio"], [0.8, 1.25])
        frame[f"{key}_asym"] = bins(m["asymmetry"], [0.8, 1.25])
        frame[f"{key}_rhythm"] = bins(m["regularity"], [0.4, 0.8])
    frame["wave_align"] = frame[[f"w{scale:g}_dir".replace(".", "p") for scale in scales]].sum(
        axis=1
    )
    return frame


def build_dataset(paths):
    frames = []
    for path in paths:
        frame = wave_states(read_prices(path, "hourly"))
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
    options = {"columns": COLUMNS, "anchor": WAVE_COLUMNS}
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
        _base, rules = mine_rules(group, min_events=80, columns=COLUMNS, anchor=WAVE_COLUMNS)
        keep = ["combo", "n", "rate", "p_value", *[c for c in COLUMNS if c in rules]]
        report["final_rules_by_hour"][int(hour)] = (
            [
                {key: value for key, value in row.items() if pd.notna(value)}
                for row in (rules.sort_values("p_value").head(5)[keep].to_dict("records"))
            ]
            if len(rules)
            else []
        )
    (output / "report.json").write_text(json.dumps(report, indent=2, default=str, allow_nan=False))
    return report


if __name__ == "__main__":
    print(json.dumps(run(sys.argv[1], sys.argv[2]), indent=2, default=str))
