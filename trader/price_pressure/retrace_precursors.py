"""What precedes a retracement? Compare each feature's top and bottom quintile retrace rates,
holding session hour/weekday and volatility fixed by stratifying, and check the sign in both
halves of the sample.
"""

import sys

import numpy as np
import pandas as pd

from . import daily_pullback, pullback
from .hybrid_miner import COLUMNS


def stratum_effect(frame, feature, label, strata):
    pct = frame.groupby(strata)[feature].rank(pct=True, method="average")
    top, bottom = pct > 0.8, pct <= 0.2
    rows = []
    for _, group in frame.assign(top=top, bottom=bottom).groupby(strata):
        hi, lo = group[group.top], group[group.bottom]
        if len(hi) < 20 or len(lo) < 20:
            continue
        diff = hi[label].mean() - lo[label].mean()
        p = group[label].mean()
        variance = p * (1 - p) * (1 / len(hi) + 1 / len(lo))
        rows.append((diff, variance, len(hi) + len(lo)))
    if not rows:
        return np.nan, np.nan
    diffs, variances, weights = (np.array(x) for x in zip(*rows, strict=True))
    weights = weights / weights.sum()
    return float((diffs * weights).sum()), float(np.sqrt((variances * weights**2).sum()))


def report(table, features, strata_columns, label, title):
    frame = table[table[label].notna()].copy()
    for column in strata_columns:
        frame["_s_" + column] = pd.qcut(frame[column], 3, labels=False, duplicates="drop")
    strata = [c for c in frame.columns if c.startswith("_s_")] + ["_lead"]
    frame["_lead"] = frame["session_hour"] if "session_hour" in frame else frame["weekday"]
    middle = frame.date.sort_values().iloc[len(frame) // 2]
    out = []
    for feature in features:
        if frame[feature].nunique() < 3:
            continue
        diff, error = stratum_effect(frame, feature, label, strata)
        first, _ = stratum_effect(frame[frame.date < middle], feature, label, strata)
        second, _ = stratum_effect(frame[frame.date >= middle], feature, label, strata)
        out.append((feature, diff, diff / error if error else np.nan, first, second))
    result = pd.DataFrame(out, columns=["feature", "top_minus_bottom", "z", "half1", "half2"])
    result = result.reindex(result.z.abs().sort_values(ascending=False).index)
    print(f"\n{title}: base retrace rate {frame[label].mean():.3f}, n={len(frame)}")
    print(result.head(10).round(3).to_string(index=False))
    print(f"features with |z|>2: {(result.z.abs() > 2).sum()} of {len(result)}")


def with_signed(table, columns, direction):
    # signed copies are positive when the feature points the same way as the current trend
    signed = table[columns].astype(float).mul(table[direction], axis=0).add_suffix("_dir")
    return pd.concat([table, signed], axis=1), [*columns, *signed.columns]


def main():
    hourly, hourly_columns = with_signed(pullback.build_table(sys.argv[1]), COLUMNS, "w2_dir")
    daily_base = [*daily_pullback.TREND, *daily_pullback.BASELINE]
    daily, daily_columns = with_signed(
        daily_pullback.build_table(sys.argv[2]), daily_base, "direction"
    )
    for frame in (hourly, daily):
        frame["reversal"] = 1.0 - frame.extend_first
    for label in ("retrace", "reversal"):
        report(hourly, hourly_columns, ["vol_burst", "bar_range"], label, f"HOURLY {label}")
        report(daily, daily_columns, ["range_20"], label, f"DAILY {label}")


if __name__ == "__main__":
    main()
