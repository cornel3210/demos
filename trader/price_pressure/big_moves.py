"""After big moves (single bars or 2-3 bar compounding runs), how often does price reverse?

A run is the consecutive same-direction bars ending at bar t-1 (kept within one session for
hourly data), capped at length 3. Its size is the run's log move divided by trailing
one-bar sigma times sqrt(length). Reversal is measured from bar t-1's close against the run.
Drift is removed by comparing with the same measure over all bars in the run's direction.
"""

import sys
from pathlib import Path

import numpy as np
import pandas as pd

from price_pressure.data import read_prices

SETTINGS = {
    "daily": {"base": 60, "horizons": (1, 2, 3, 5)},
    "hourly": {"base": 140, "horizons": (1, 2, 3)},
}
TIERS = (2.0, 3.0)
EXCURSION = 1.0


def stock_frame(path, frequency):
    cfg = SETTINGS[frequency]
    raw = read_prices(path, frequency)
    stamp = pd.to_datetime(raw.timestamp, utc=True)
    if frequency == "hourly":
        stamp = stamp.dt.tz_convert("America/New_York")
    day = stamp.dt.tz_localize(None).dt.normalize().reset_index(drop=True)
    close = np.log(raw.close).reset_index(drop=True)
    high = np.log(raw.high).reset_index(drop=True)
    low = np.log(raw.low).reset_index(drop=True)
    ret = close.diff()
    sigma = ret.rolling(cfg["base"]).std()
    sign = np.sign(ret)
    keep = pd.Series(True, index=ret.index) if frequency == "daily" else (day == day.shift(1))
    # run length of same-sign bars ending at each bar, broken at session boundaries
    run = np.ones(len(ret), dtype=int)
    values, boundary = sign.to_numpy(), keep.to_numpy()
    for i in range(1, len(ret)):
        if values[i] != 0 and values[i] == values[i - 1] and boundary[i]:
            run[i] = run[i - 1] + 1
    length = pd.Series(np.minimum(run, 3), index=ret.index)
    move = sum(ret.shift(k).where(length > k, 0.0) for k in range(3))
    size = move.abs() / (sigma * np.sqrt(length))
    # the event is known at bar t-1; the target window starts at bar t
    frame = pd.DataFrame(
        {
            "date": day.shift(-1),
            "stock": Path(path).stem,
            "length": length,
            "size": size,
            "dir": np.sign(move),
            "sigma": sigma,
        }
    )
    for horizon in cfg["horizons"]:
        forward = (close.shift(-horizon) - close) / (sigma * np.sqrt(horizon))
        if frequency == "hourly":
            forward = forward.where(day.shift(-horizon) == day)
        frame[f"fwd{horizon}"] = forward
    horizon = 3
    ahead_high = pd.concat([high.shift(-k) for k in range(1, horizon + 1)], axis=1).max(axis=1)
    ahead_low = pd.concat([low.shift(-k) for k in range(1, horizon + 1)], axis=1).min(axis=1)
    up_excursion = (ahead_high - close) / sigma
    down_excursion = (close - ahead_low) / sigma
    if frequency == "hourly":
        same = day.shift(-horizon) == day
        up_excursion, down_excursion = up_excursion.where(same), down_excursion.where(same)
    frame["up_exc"], frame["down_exc"] = up_excursion, down_excursion
    return frame.dropna(subset=["size", "dir", "sigma"])


def block_mean(frame, column, rng, block):
    per_date = frame.groupby("date")[column].mean()
    values, count = per_date.to_numpy(), len(per_date)
    if count <= block + 1:
        return float(per_date.mean()), np.nan, np.nan
    draws = []
    for _ in range(300):
        starts = rng.integers(0, count - block + 1, size=(count + block - 1) // block)
        draws.append(values[(starts[:, None] + np.arange(block)).ravel()[:count]].mean())
    return float(per_date.mean()), *np.quantile(draws, [0.025, 0.975])


def excursions(frame):
    valid = frame.dropna(subset=["up_exc", "down_exc"])
    against = np.where(valid.dir > 0, valid.down_exc, valid.up_exc)
    withrun = np.where(valid.dir > 0, valid.up_exc, valid.down_exc)
    return (against >= EXCURSION).mean() * 100, (withrun >= EXCURSION).mean() * 100, len(valid)


def main(data_dir, frequency):
    horizons = SETTINGS[frequency]["horizons"]
    table = pd.concat(
        [stock_frame(p, frequency) for p in sorted(Path(data_dir).glob("*.csv"))],
        ignore_index=True,
    )
    table = table[table.dir != 0]
    block = 10 if frequency == "daily" else 20
    rng = np.random.default_rng(6)
    # drift baselines from every bar, per direction of the move being compared
    base_share, base_move = {}, {}
    for horizon in horizons:
        for direction in (1, -1):
            sub = table[table.dir == direction][f"fwd{horizon}"].dropna()
            base_share[(horizon, direction)] = float((sub * -direction > 0).mean())
            base_move[(horizon, direction)] = float((sub * -direction).mean())
    print(f"{frequency}: {table.stock.nunique()} stocks, {len(table)} bars")
    print(
        "Cell: reversal% (excess over drift baseline, pp), mean excess reversal in sigma [95% CI]"
    )
    against, withrun, _ = excursions(table)
    print(
        f"all bars, within 3 bars: P(>= {EXCURSION:g} sigma against) {against:.1f}% "
        f"vs with {withrun:.1f}%"
    )
    for length in (1, 2, 3):
        for tier in TIERS:
            sub = table[(table.length == length) & (table["size"] >= tier)]
            if len(sub) < 50:
                continue
            print(
                f"\nrun={length} size>={tier:g}sigma n={len(sub)} "
                f"(up {int((sub.dir > 0).sum())}/down {int((sub.dir < 0).sum())})"
            )
            for horizon in horizons:
                part = sub.dropna(subset=[f"fwd{horizon}"]).copy()
                if len(part) < 50:
                    continue
                rev = -part.dir * part[f"fwd{horizon}"]
                part["excess"] = rev - part.dir.map(lambda d, h=horizon: base_move[(h, int(d))])
                share = part.dir.map(lambda d, h=horizon: base_share[(h, int(d))]).mean()
                mean, low, high = block_mean(part, "excess", rng, block)
                print(
                    f"   next {horizon}: n={len(part):6d} reversal {100 * (rev > 0).mean():4.1f}% "
                    f"({100 * ((rev > 0).mean() - share):+.1f}pp)  {mean:+.3f} [{low:+.2f},{high:+.2f}]"
                )
            against, withrun, count = excursions(sub)
            print(
                f"   within 3 bars (n={count}): >= {EXCURSION:g} sigma AGAINST the run "
                f"{against:.1f}% vs WITH {withrun:.1f}%"
            )


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
