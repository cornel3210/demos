"""Pre-specified classic signals, fixed parameters, equal-weight combo, monthly rebalance, no fitting."""

import warnings

import numpy as np
import pandas as pd

from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
COST = 0.0010
TOP = 0.2
START = "2017-07-01"


def z(df):
    return df.sub(df.mean(axis=1), axis=0).div(df.std(axis=1), axis=0)


def stat(x, ppy):
    x = x.dropna()
    return x.mean() * ppy, x.mean() / x.std() * np.sqrt(ppy), x.mean() / x.std() * np.sqrt(len(x))


def main():
    data, _ = load()
    c, o = data["Close"], data["Open"]
    ret = c.pct_change()
    signals = {
        "mom_12_1": c.shift(21) / c.shift(252) - 1,
        "rev_1m": -(c / c.shift(21) - 1),
        "high_52w": c / c.rolling(252).max(),
        "low_vol": -ret.rolling(60).std(),
        "trend_200": c / c.rolling(200).mean() - 1,
    }
    z_all = {k: z(v) for k, v in signals.items()}
    signals["combo_5"] = sum(z_all.values()) / len(z_all)
    signals["combo_no_rev"] = sum(v for k, v in z_all.items() if k != "rev_1m") / 4
    H = 21
    idx = c.index
    rows = np.arange(260, len(idx) - H - 2, H)
    rows = rows[idx[rows] >= START]
    raw = c.shift(-H) / o.shift(-1) - 1
    ppy = 252 / H
    ew = pd.Series({idx[r]: raw.iloc[r].mean() for r in rows})
    market = ew
    print(f"{c.shape[1]} stocks, {len(rows)} monthly periods from {idx[rows[0]].date()}")
    print(f"equal-weight universe: ann={stat(ew, ppy)[0]:.1%} sharpe={stat(ew, ppy)[1]:.2f}\n")
    summary = []
    for name, s in signals.items():
        prev, lo, ls = set(), [], []
        for r in rows:
            sc = s.iloc[r].dropna()
            fwd = raw.iloc[r].dropna()
            sc = sc[sc.index.isin(fwd.index)]
            k = int(len(sc) * TOP)
            if k < 5:
                lo.append(np.nan)
                ls.append(np.nan)
                continue
            long, short = set(sc.nlargest(k).index), set(sc.nsmallest(k).index)
            turn = 1 - len(long & prev) / k
            prev = long
            lg, sh = fwd[list(long)].mean(), fwd[list(short)].mean()
            lo.append(lg - 2 * COST * turn)
            ls.append(lg - sh - 4 * COST * turn)
        lo, ls = pd.Series(lo, index=ew.index), pd.Series(ls, index=ew.index)
        ex = lo - market
        beta = np.polyfit(market, lo, 1)[0]
        alpha = lo - beta * market
        half = len(lo) // 2
        a_ann, a_sh, a_t = stat(alpha, ppy)
        summary.append(
            dict(
                signal=name,
                long_ann=lo.mean() * ppy,
                long_sharpe=stat(lo, ppy)[1],
                excess_ann=ex.mean() * ppy,
                beta=beta,
                alpha_ann=a_ann,
                alpha_t=a_t,
                alpha_1st_half=alpha[:half].mean() * ppy,
                alpha_2nd_half=alpha[half:].mean() * ppy,
                ls_ann=ls.mean() * ppy,
                ls_sharpe=stat(ls, ppy)[1],
            )
        )
    pd.set_option("display.width", 220)
    print(pd.DataFrame(summary).round(3).to_string(index=False))


if __name__ == "__main__":
    main()
