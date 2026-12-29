"""How often do exhaustion gaps and head-and-shoulders patterns precede a reversal?

Both patterns are detected causally. Outcome at horizon H: price moves sigma*sqrt(H) in the
pattern's expected direction before it moves that far the other way, measured from the signal
bar's close. Each pattern is compared with the same outcome measured after ordinary bars that
sit in the same kind of prior trend (so bull-market drift does not flatter the result).
"""

import sys
from pathlib import Path

import numpy as np
import pandas as pd

from .data import read_prices
from .lag_study import SETTINGS

HORIZONS = (3, 10, 20)
TREND_BARS = 10
SWING_SIGMA = 3.0
WINDOWS = {"daily": (15, 120, 20), "hourly": (30, 300, 50)}  # span min/max, bars to neckline break


def forward_outcome(s, sigma, expected, horizon):
    """1 if the expected-direction move comes first, 0 if the opposite does, else nan."""
    n = len(s)
    path = np.full((n, horizon), np.nan)
    for k in range(1, horizon + 1):
        path[: n - k, k - 1] = (s[k:] - s[: n - k]) * expected[: n - k]
    theta = (sigma * np.sqrt(horizon))[:, None]
    win, lose = path >= theta, path <= -theta
    first_win = np.where(win.any(axis=1), win.argmax(axis=1), 999)
    first_lose = np.where(lose.any(axis=1), lose.argmax(axis=1), 999)
    out = np.where(first_win < first_lose, 1.0, np.where(first_lose < first_win, 0.0, np.nan))
    out[~np.isfinite(path[:, -1]) | ~np.isfinite(sigma)] = np.nan
    return out


def head_shoulders_events(s, sigma, windows):
    min_age, max_age, break_within = windows
    """Causal head-and-shoulders (tops in s) with neckline-break trigger. Returns event rows."""
    events = []
    pivots = []  # (type, index, value)
    mode, ext, ext_i = "up", s[0], 0
    triggered = None
    for t in range(1, len(s)):
        if not np.isfinite(sigma[t]):
            ext, ext_i = max(ext, s[t]) if mode == "up" else min(ext, s[t]), t
            continue
        threshold = SWING_SIGMA * sigma[t]
        if mode == "up":
            if s[t] > ext:
                ext, ext_i = s[t], t
            elif ext - s[t] >= threshold:
                pivots.append(("H", ext_i, ext))
                mode, ext, ext_i = "down", s[t], t
                triggered = None
        else:
            if s[t] < ext:
                ext, ext_i = s[t], t
            elif s[t] - ext >= threshold:
                pivots.append(("L", ext_i, ext))
                mode, ext, ext_i = "up", s[t], t
        if mode != "down" or len(pivots) < 5 or triggered == len(pivots):
            continue
        kinds = [p[0] for p in pivots[-5:]]
        if kinds != ["H", "L", "H", "L", "H"]:
            continue
        (_, i1, h1), (_, il1, l1), _head, (_, il2, l2), (_, i3, h3) = pivots[-5:]
        h2 = _head[2]
        neck_mean = (l1 + l2) / 2
        height = h2 - neck_mean
        if height <= 0 or h2 <= max(h1, h3) + 0.15 * height or abs(h1 - h3) > 0.5 * height:
            continue
        if not min_age <= t - i1 <= max_age or t - i3 > break_within or il2 == il1:
            continue
        neck = l1 + (l2 - l1) * (t - il1) / (il2 - il1)
        previous = l1 + (l2 - l1) * (t - 1 - il1) / (il2 - il1)
        if s[t] < neck and s[t - 1] >= previous:
            triggered = len(pivots)
            events.append((t, h2, neck, neck - height))
    return events


def stock_events(path, frequency, gap_sigma):
    cfg = SETTINGS[frequency]
    raw = read_prices(path, frequency).reset_index(drop=True)
    stamp = pd.to_datetime(raw.timestamp, utc=True)
    if frequency == "hourly":
        stamp = stamp.dt.tz_convert("America/New_York")
    day = stamp.dt.tz_localize(None).dt.normalize()
    close, open_, high, low = (np.log(raw[c]).to_numpy() for c in ("close", "open", "high", "low"))
    sigma = pd.Series(close).diff().rolling(cfg["sigma"]).std().to_numpy()
    n = len(close)
    prior = np.full(n, np.nan)
    prior[TREND_BARS:] = close[TREND_BARS:] - close[:-TREND_BARS]
    extended_up = prior >= 2 * sigma * np.sqrt(TREND_BARS)
    extended_down = prior <= -2 * sigma * np.sqrt(TREND_BARS)
    gap = open_ - np.concatenate([[np.nan], close[:-1]])
    if frequency == "hourly":
        first_bar = (day != day.shift(1)).to_numpy()
        gap = np.where(first_bar, gap, np.nan)
    rows = []

    def add(name, mask, expected_sign, s, expected_in_s):
        for h in HORIZONS:
            outcome = forward_outcome(s, sigma, expected_in_s, h)
            for i in np.flatnonzero(mask & np.isfinite(outcome)):
                rows.append((name, h, day.iloc[i], Path(path).stem, outcome[i]))

    up = np.full(n, -1.0)  # expected reversal is down after an up-trend
    # baselines: all bars in an extended up/down trend, no gap condition
    add("base: extended up-trend bars -> down", extended_up, -1, close, up)
    add("base: extended down-trend bars -> up", extended_down, 1, close, -up)
    big_up = np.nan_to_num(gap) >= gap_sigma * np.nan_to_num(sigma, nan=np.inf)
    big_dn = np.nan_to_num(gap) <= -gap_sigma * np.nan_to_num(sigma, nan=np.inf)
    add("exhaustion gap up (after extended up-trend) -> down", extended_up & big_up, -1, close, up)
    add(
        "exhaustion gap down (after extended down-trend) -> up",
        extended_down & big_dn,
        1,
        close,
        -up,
    )
    add("gap up with no extended trend -> down (comparison)", ~extended_up & big_up, -1, close, up)
    add(
        "gap down with no extended trend -> up (comparison)", ~extended_down & big_dn, 1, close, -up
    )
    # gap fill: up-gap fully retraced (low <= previous close) within H bars after an extended up-trend
    previous_close = np.concatenate([[np.nan], close[:-1]])
    for label, mask, sign in (
        ("gap up", extended_up & big_up, 1),
        ("gap down", extended_down & big_dn, -1),
    ):
        for h in HORIZONS:
            filled = np.full(n, np.nan)
            for i in np.flatnonzero(mask):
                if i + h < n:
                    if sign > 0:
                        filled[i] = float(low[i : i + h + 1].min() <= previous_close[i])
                    else:
                        filled[i] = float(high[i : i + h + 1].max() >= previous_close[i])
            for i in np.flatnonzero(np.isfinite(filled)):
                rows.append(
                    (
                        f"{label} filled within H bars (extended trend)",
                        h,
                        day.iloc[i],
                        Path(path).stem,
                        filled[i],
                    )
                )
    # head and shoulders: tops in price, inverse tops in -price
    structures = {}
    for name, s, expected in (
        ("head & shoulders (top) -> down", close, -up),
        ("inverse head & shoulders -> up", -close, -up),
    ):
        # expected move in s-space is always down
        events = head_shoulders_events(s, sigma, WINDOWS[frequency])
        mask = np.zeros(n, dtype=bool)
        for t, *_ in events:
            mask[t] = True
        add(name, mask, 0, s, -np.ones(n))
        structures[name] = (events, s)
        prior_s = np.full(n, np.nan)
        prior_s[20:] = s[20:] - s[:-20]
        context = prior_s >= sigma * np.sqrt(20)
        add(
            f"base for [{name}]: bars after an up-move in the pattern's orientation",
            context,
            0,
            s,
            -np.ones(n),
        )
        # measured-move: target (neckline - height) before stop (head) on closes, 40 bars
        for t, head, neck, target in events:
            end = min(t + 40, n - 1)
            hit = np.nan
            for k in range(t + 1, end + 1):
                if s[k] <= target:
                    hit = 1.0
                    break
                if s[k] >= head:
                    hit = 0.0
                    break
            if np.isfinite(hit):
                benchmark = (head - s[t]) / (head - target)
                rows.append(
                    (
                        f"{name}: measured-move target first (benchmark in col 6)",
                        0,
                        day.iloc[t],
                        Path(path).stem,
                        hit,
                        benchmark,
                    )
                )
    return rows


def month_bootstrap(frame, rng, repeats=300):
    months = frame.date.dt.to_period("M")
    groups = [g.value.to_numpy() for _, g in frame.groupby(months)]
    means = []
    for _ in range(repeats):
        pick = rng.integers(0, len(groups), len(groups))
        values = np.concatenate([groups[i] for i in pick])
        means.append(values.mean())
    return np.quantile(means, [0.025, 0.975])


def main(data_dir, frequency, gap_sigma):
    gap_sigma = float(gap_sigma)
    paths = sorted(Path(data_dir).glob("*.csv"))
    rows = []
    for p in paths:
        rows.extend(stock_events(p, frequency, gap_sigma))
    width = max(len(r) for r in rows)
    frame = pd.DataFrame([r + (np.nan,) * (width - len(r)) for r in rows])
    frame.columns = ["name", "horizon", "date", "stock", "value", "benchmark"][:width]
    rng = np.random.default_rng(3)
    print(f"{frequency}, gap threshold {gap_sigma:g} sigma, swing threshold {SWING_SIGMA:g} sigma")
    names = frame.name.unique()
    for name in sorted(names, key=lambda x: (x.startswith("base"), x)):
        part = frame[frame.name == name]
        if "measured-move" in name:
            sub = part[part.horizon == 0]
            low, high = month_bootstrap(sub, rng)
            print(
                f"\n{name}\n  n={len(sub)} target-first {100 * sub.value.mean():.1f}% [{100 * low:.1f}, {100 * high:.1f}]"
                f"  vs random-walk benchmark {100 * sub.benchmark.mean():.1f}%"
            )
            continue
        print(f"\n{name}")
        for h in HORIZONS:
            sub = part[part.horizon == h]
            if len(sub) < 30:
                continue
            low, high = month_bootstrap(sub, rng)
            print(
                f"  H={h:2d}: n={len(sub):6d}  {100 * sub.value.mean():5.1f}%  95% CI [{100 * low:.1f}, {100 * high:.1f}]"
            )


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "1.0")
