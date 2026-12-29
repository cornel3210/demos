"""P(up) and mean forward return by position of price vs MA20/50/100/200 and by MA ordering. 467 stocks."""

import warnings

import numpy as np
import pandas as pd

from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
WINDOWS = (20, 50, 100, 200)
HORIZONS = (20, 60)
FIRST = "2017-07-01"
SPLIT = "2022-01-01"


def main():
    data, _ = load()
    c, o = data["Close"], data["Open"]
    ma = {w: c.rolling(w).mean() for w in WINDOWS}
    above = {w: (c > ma[w]) for w in WINDOWS}
    n_above = sum(above[w].astype(int) for w in WINDOWS)
    valid = ma[200].notna()
    stack_bull = (ma[20] > ma[50]) & (ma[50] > ma[100]) & (ma[100] > ma[200])
    stack_bear = (ma[20] < ma[50]) & (ma[50] < ma[100]) & (ma[100] < ma[200])
    conds = {f"above {k} of 4 MAs": (n_above == k) for k in range(5)}
    conds.update(
        {
            "above MA200 only (below 20/50/100)": above[200] & ~above[20] & ~above[50] & ~above[100],
            "below MA200 only (above 20/50/100)": ~above[200] & above[20] & above[50] & above[100],
            "above MA200, below MA20 (pullback)": above[200] & ~above[20],
            "below MA200, above MA20 (bounce)": ~above[200] & above[20],
            "bullish stack (20>50>100>200)": stack_bull,
            "bearish stack (20<50<100<200)": stack_bear,
            "above 200 AND MA200 rising 20d": above[200] & (ma[200] > ma[200].shift(20)),
            "below 200 AND MA200 falling 20d": ~above[200] & (ma[200] < ma[200].shift(20)),
        }
    )
    for h in HORIZONS:
        raw = c.shift(-h) / o.shift(-1) - 1
        ab = raw.sub(raw.mean(axis=1), axis=0)
        ok = valid & raw.notna()
        ok = ok & (c.index >= FIRST)[:, None]
        base_up = (raw.where(ok) > 0).sum().sum() / ok.sum().sum()
        base_ret = raw.where(ok).mean(axis=1).mean() * 1e4
        print(f"\n=== forward {h} trading days (entry next open) ===")
        print(f"baseline: P(up)={base_up:.1%} mean={base_ret:.0f} bps")
        rows = []
        for name, cond in conds.items():
            m = cond & ok
            n = m.sum().sum()
            up = (raw.where(m) > 0).sum().sum() / n
            d_ab = ab.where(m).mean(axis=1).dropna()
            d_raw = raw.where(m).mean(axis=1).dropna()
            up_pre = (raw.where(m & (c.index < SPLIT)[:, None]) > 0).sum().sum() / (m & (c.index < SPLIT)[:, None]).sum().sum()
            up_post = (raw.where(m & (c.index >= SPLIT)[:, None]) > 0).sum().sum() / (m & (c.index >= SPLIT)[:, None]).sum().sum()
            rows.append(
                dict(
                    state=name,
                    events=int(n),
                    p_up=up,
                    p_up_pre22=up_pre,
                    p_up_post22=up_post,
                    mean_bps=d_raw.mean() * 1e4,
                    abn_bps=d_ab.mean() * 1e4,
                    abn_t=d_ab.mean() / d_ab.std() * np.sqrt(len(d_ab)),
                )
            )
        pd.set_option("display.width", 220)
        print(pd.DataFrame(rows).round(3).to_string(index=False))


if __name__ == "__main__":
    main()
