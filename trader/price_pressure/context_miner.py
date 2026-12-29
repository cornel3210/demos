"""Selective next-hour direction study using hourly, daily and weekly contexts.

Contexts are discrete states of recent hourly, daily and weekly moves, ordered by how
recent they are. Rules are mined on past data only, filtered for statistical
significance (Benjamini-Hochberg) and split-half stability, and then used to call
direction on the next period. The model abstains whenever no mined rule is active.
"""

import itertools
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import norm

from .data import read_prices

# Ordered from the most recent context to the least recent.
STATE_COLUMNS = [
    "h_last",
    "h_last3",
    "day_so_far",
    "prior_day",
    "prior_3days",
    "week_so_far",
    "prior_week",
]
CLOCK_COLUMNS = ["session_hour", "weekday"]
CONTEXT_COLUMNS = [*STATE_COLUMNS, *CLOCK_COLUMNS]
STATE_THRESHOLD = 0.5


def state(values, threshold=STATE_THRESHOLD):
    return pd.Series(
        np.select([values > threshold, values < -threshold], [1, -1], 0), index=values.index
    )


def stock_contexts(raw):
    frame = raw.copy()
    local = pd.to_datetime(frame.timestamp, utc=True).dt.tz_convert("America/New_York")
    frame["date"] = local.dt.tz_localize(None).dt.normalize()
    frame["session_hour"] = frame.groupby("date").cumcount()
    frame["weekday"] = frame.date.dt.weekday
    week = frame.date - pd.to_timedelta(frame.weekday, unit="D")
    close, open_ = frame.close, frame.open
    returns = np.log(close).diff()
    sigma = returns.rolling(140).std().shift(1)
    out = pd.DataFrame(
        {
            "timestamp": frame.timestamp,
            "date": frame.date,
            "session_hour": frame.session_hour,
            "weekday": frame.weekday,
            "target_return": returns,
        }
    )
    # Context values use bars strictly before the target bar.
    prior_close = close.shift(1)
    out["h_last"] = state(returns.shift(1) / sigma)
    out["h_last3"] = state(np.log(prior_close / close.shift(4)) / (sigma * np.sqrt(3)))
    day_open = open_.groupby(frame.date).transform("first")
    bars_so_far = frame.session_hour.clip(lower=1)
    day_move = np.log(prior_close / day_open) / (sigma * np.sqrt(bars_so_far))
    out["day_so_far"] = state(day_move.where(frame.session_hour > 0, 0.0))
    day_close = close.groupby(frame.date).transform("last")
    daily = pd.DataFrame({"date": frame.date, "close": day_close}).drop_duplicates("date")
    daily = daily.set_index("date").close
    daily_ret = np.log(daily).diff()
    daily_sigma = daily_ret.rolling(60).std().shift(1)
    previous_day = (daily_ret.shift(1) / daily_sigma).rename("v")
    previous_3 = (np.log(daily.shift(1) / daily.shift(4)) / (daily_sigma * np.sqrt(3))).rename("v")
    out["prior_day"] = state(frame.date.map(previous_day).astype(float))
    out["prior_3days"] = state(frame.date.map(previous_3).astype(float))
    week_close = daily.groupby(daily.index - pd.to_timedelta(daily.index.weekday, unit="D")).last()
    week_open = daily.groupby(daily.index - pd.to_timedelta(daily.index.weekday, unit="D")).first()
    prior_week_return = np.log(week_close / week_close.shift(1)).shift(1)
    week_sigma = np.log(week_close).diff().rolling(26).std().shift(1)
    out["prior_week"] = state((prior_week_return / week_sigma).reindex(week).set_axis(frame.index))
    previous_close_day = daily.shift(1).reindex(frame.date).set_axis(frame.index)
    week_start = week_open.reindex(week).set_axis(frame.index)
    anchor = previous_close_day.where(frame.weekday > 0, np.nan)
    start = np.where(frame.weekday > 0, week_start, np.nan)
    week_move = np.log(anchor / start)
    week_scale = (daily_sigma.reindex(frame.date).set_axis(frame.index)) * np.sqrt(
        frame.weekday.clip(lower=1)
    )
    out["week_so_far"] = state((week_move / week_scale).fillna(0.0))
    return out


def build_dataset(paths):
    frames = []
    for path in paths:
        frame = stock_contexts(read_prices(path, "hourly"))
        frame.insert(0, "instrument", path.stem)
        frames.append(frame)
    table = pd.concat(frames, ignore_index=True)
    table = table.dropna(subset=[*CONTEXT_COLUMNS, "target_return"])
    table = table[table.target_return != 0].reset_index(drop=True)
    table["up"] = (table.target_return > 0).astype(int)
    table[CONTEXT_COLUMNS] = table[CONTEXT_COLUMNS].astype(int)
    return table


def mine_rules(train, max_depth=3, min_events=150, fdr=0.05, label="up", columns=None, anchor=None):
    anchor = set(anchor or STATE_COLUMNS)
    base = float(train[label].mean())
    midpoint = train.date.sort_values().iloc[len(train) // 2]
    second = (train.date >= midpoint).to_numpy()
    outcome = train[label].to_numpy().astype(float)
    names = list(columns or CONTEXT_COLUMNS)
    values = {name: train[name].to_numpy() for name in names}
    low = {name: values[name].min() for name in names}
    radix = {name: int(values[name].max() - low[name] + 1) for name in names}
    candidates = []
    for depth in range(1, max_depth + 1):
        for combo in itertools.combinations(names, depth):
            if not set(combo) & anchor:
                continue
            code = np.zeros(len(train), dtype=np.int64)
            for name in combo:
                code = code * radix[name] + (values[name] - low[name])
            size = int(np.prod([radix[name] for name in combo]))
            n1 = np.bincount(code[~second], minlength=size)
            n2 = np.bincount(code[second], minlength=size)
            u1 = np.bincount(code[~second], weights=outcome[~second], minlength=size)
            u2 = np.bincount(code[second], weights=outcome[second], minlength=size)
            total = n1 + n2
            index = np.nonzero(total >= min_events)[0]
            if not len(index):
                continue
            stats = pd.DataFrame(
                {
                    "n": total[index],
                    "ups": u1[index] + u2[index],
                    "n1": n1[index],
                    "ups1": u1[index],
                    "n2": n2[index],
                    "ups2": u2[index],
                }
            )
            remainder = index.copy()
            for name in reversed(combo):
                stats[name] = remainder % radix[name] + low[name]
                remainder //= radix[name]
            stats["combo"] = ",".join(combo)
            candidates.append(stats)
    if not candidates:
        return base, pd.DataFrame()
    table = pd.concat(candidates, ignore_index=True)
    rate = table.ups / table.n
    z = (rate - base) / np.sqrt(base * (1 - base) / table.n)
    table["rate"] = rate
    table["p_value"] = 2 * norm.sf(np.abs(z))
    ranked = table.sort_values("p_value")
    passing = ranked.p_value.to_numpy() <= (fdr * np.arange(1, len(ranked) + 1) / len(ranked))
    cutoff = np.nonzero(passing)[0].max() + 1 if passing.any() else 0
    selected = ranked.iloc[:cutoff].copy()
    sign = np.sign(selected.rate - base)
    stable = (
        (np.sign(selected.ups1 / selected.n1 - base) == sign)
        & (np.sign(selected.ups2 / selected.n2 - base) == sign)
        & (selected.n1 >= min_events // 4)
        & (selected.n2 >= min_events // 4)
    )
    return base, selected[stable].reset_index(drop=True)


def apply_rules(test, rules, base):
    score = np.zeros(len(test))
    active = np.zeros(len(test))
    for combo, group in rules.groupby("combo"):
        keys = combo.split(",")
        edge = group[[*keys]].assign(edge=(group.rate - base).to_numpy())
        merged = test[keys].merge(edge, on=keys, how="left")
        values = merged.edge.to_numpy()
        hit = ~np.isnan(values)
        score[hit] += values[hit]
        active[hit] += 1
    with np.errstate(invalid="ignore", divide="ignore"):
        mean_edge = np.where(active > 0, score / np.maximum(active, 1), np.nan)
    return mean_edge, active


def walk_forward(
    table,
    label="up",
    first_test="2024-10-01",
    step_months=3,
    shuffle_seed=None,
    columns=None,
    anchor=None,
):
    hour_columns = columns or [c for c in CONTEXT_COLUMNS if c != "session_hour"]
    hour_min_events = 80
    rng = np.random.default_rng(shuffle_seed) if shuffle_seed is not None else None
    starts = pd.date_range(first_test, table.date.max(), freq=f"{step_months}MS")
    records, rule_counts = [], []
    for start in starts:
        end = start + pd.DateOffset(months=step_months)
        train = table[table.date < start - pd.Timedelta(days=7)]
        test = table[(table.date >= start) & (table.date < end)]
        if len(test) < 200 or len(train) < 5000:
            continue
        if rng is not None:
            train = train.assign(**{label: rng.permutation(train[label].to_numpy())})
        counts = {}
        for hour in sorted(train.session_hour.unique()):
            hour_train = train[train.session_hour == hour]
            hour_test = test[test.session_hour == hour]
            if len(hour_test) < 20 or len(hour_train) < 1500:
                continue
            base, rules = mine_rules(
                hour_train,
                min_events=hour_min_events,
                label=label,
                columns=hour_columns,
                anchor=anchor,
            )
            counts[int(hour)] = len(rules)
            part = hour_test[["instrument", "date", "timestamp", "session_hour", label]].copy()
            part["fold"] = str(start.date())
            part["baseline"] = base
            if len(rules):
                part["edge"], part["active"] = apply_rules(hour_test, rules, base)
            else:
                part["edge"], part["active"] = np.nan, 0.0
            records.append(part)
        rule_counts.append({"fold": str(start.date()), "rules_by_hour": counts})
    return pd.concat(records, ignore_index=True), rule_counts


def summarize(predictions, label="up", seed=42, draws=500):
    called = predictions[predictions.edge.notna() & (predictions.edge != 0)].copy()
    result = {
        "test_rows": len(predictions),
        "called_rows": len(called),
        "coverage": float(len(called) / max(len(predictions), 1)),
    }
    if len(called) < 30:
        return result | {"accuracy": None}
    called["hit"] = ((called.edge > 0).astype(int) == called[label]).astype(float)
    majority = (called.baseline >= 0.5).astype(int)
    called["base_hit"] = (majority == called[label]).astype(float)
    result["accuracy"] = float(called.hit.mean())
    result["majority_accuracy_same_rows"] = float(called.base_hit.mean())
    result["up_calls"] = float((called.edge > 0).mean())
    daily = called.groupby("date")[["hit", "base_hit"]].mean()
    gain = (daily.hit - daily.base_hit).to_numpy()
    rng = np.random.default_rng(seed)
    samples = []
    for _ in range(draws):
        starts = rng.integers(0, len(gain) - 4, size=(len(gain) + 4) // 5)
        indices = (starts[:, None] + np.arange(5)).ravel()[: len(gain)]
        samples.append(gain[indices].mean())
    low, high = np.quantile(samples, [0.025, 0.975])
    result["accuracy_gain_vs_majority"] = [float(gain.mean()), float(low), float(high)]
    result["distinct_days"] = len(daily)
    by_fold = called.groupby("fold").hit.agg(["mean", "count"])
    result["folds"] = {
        fold: [float(row["mean"]), int(row["count"])] for fold, row in by_fold.iterrows()
    }
    strong = called[called.edge.abs() >= called.edge.abs().quantile(0.75)]
    result["top_quartile_accuracy"] = float(strong.hit.mean())
    return result


def run(data_dir, output):
    table = build_dataset(sorted(Path(data_dir).glob("*.csv")))
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    predictions, rule_counts = walk_forward(table)
    predictions.to_csv(output / "predictions.csv", index=False)
    null_predictions, null_counts = walk_forward(table, shuffle_seed=7)
    report = {
        "rows": len(table),
        "context_columns": CONTEXT_COLUMNS,
        "real": summarize(predictions),
        "real_by_session_hour": {
            int(hour): summarize(group) for hour, group in predictions.groupby("session_hour")
        },
        "real_rules_per_fold": rule_counts,
        "label_shuffled_control": summarize(null_predictions),
        "shuffled_rules_per_fold": null_counts,
    }
    report["final_rules_by_hour"] = {}
    for hour, group in table.groupby("session_hour"):
        _base, rules = mine_rules(
            group,
            min_events=80,
            columns=[c for c in CONTEXT_COLUMNS if c != "session_hour"],
        )
        report["final_rules_by_hour"][int(hour)] = [
            {key: value for key, value in row.items() if pd.notna(value)}
            for row in (
                rules.sort_values("p_value")
                .head(5)[
                    ["combo", "n", "rate", "p_value", *[c for c in CONTEXT_COLUMNS if c in rules]]
                ]
                .to_dict("records")
                if len(rules)
                else []
            )
        ]
    (output / "report.json").write_text(json.dumps(report, indent=2, default=str, allow_nan=False))
    return report


if __name__ == "__main__":
    print(json.dumps(run(sys.argv[1], sys.argv[2]), indent=2, default=str))
