"""Which 200-day-average conditions precede a >=10% correction within 60 trading days? Sector ETFs + SPY + SMH."""

import time
import warnings

import numpy as np
import pandas as pd
import yfinance as yf

warnings.filterwarnings("ignore")
TICKERS = ["XLK", "XLF", "XLE", "XLV", "XLY", "XLP", "XLI", "XLU", "XLB", "SPY", "SMH", "QQQ"]
FWD, DROP = 60, -0.10


def download(t):
    for _ in range(4):
        c = yf.download(t, start="2003-01-01", auto_adjust=True, progress=False)["Close"].squeeze().dropna()
        if len(c) > 1000:
            return c
        time.sleep(3)
    return None


def conditions(c):
    s200, s50 = c.rolling(200).mean(), c.rolling(50).mean()
    ext = c / s200 - 1
    slope = s200 / s200.shift(20) - 1
    below = c < s200
    cross_dn = below & ~below.shift(1, fill_value=False)
    below3 = below & below.shift(1, fill_value=False) & below.shift(2, fill_value=False)
    sma50_below = s50 < s200
    death_recent = sma50_below & ~sma50_below.shift(10, fill_value=False)
    return {
        "all days (base rate)": pd.Series(True, index=c.index),
        "above 200d (any)": ~below,
        "below 200d (any)": below,
        "extended >+10% above 200d": ext > 0.10,
        "extended >+15% above 200d": ext > 0.15,
        "extended >+20% above 200d": ext > 0.20,
        "above 200d but under 50d (first warning)": (~below) & (c < s50),
        "just closed below 200d (cross down, day 1)": cross_dn,
        "3 closes in a row below 200d": below3,
        "below 200d AND 200d falling (20d slope<0)": below & (slope < 0),
        "below 200d AND 200d still rising": below & (slope > 0),
        "50d crossed below 200d in last 10d (death cross)": death_recent,
        "within 3% above rising 200d (retest)": (ext.between(0, 0.03)) & (slope > 0),
    }


def main():
    rows = {}
    for t in TICKERS:
        c = download(t)
        if c is None:
            print(t, "no data")
            continue
        low_fwd = pd.concat([c.shift(-k) for k in range(1, FWD + 1)], axis=1).min(axis=1)
        corr = (low_fwd / c - 1 <= DROP).where(c.shift(-FWD).notna())
        for name, cond in conditions(c).items():
            m = cond & corr.notna() & c.rolling(200).mean().notna()
            rows.setdefault(name, []).append(pd.DataFrame({"hit": corr[m].astype(float), "t": t}))
    base = None
    out = []
    for name, parts in rows.items():
        d = pd.concat(parts)
        mid = d.index.sort_values()[len(d) // 2]
        p = d["hit"].mean()
        if base is None:
            base = p
        out.append(
            dict(
                condition=name,
                n=len(d),
                p_corr10=p,
                lift=p / base,
                first_half=d[d.index < mid]["hit"].mean(),
                second_half=d[d.index >= mid]["hit"].mean(),
            )
        )
    pd.set_option("display.width", 200)
    res = pd.DataFrame(out)
    res[["p_corr10", "first_half", "second_half"]] = res[["p_corr10", "first_half", "second_half"]].round(3)
    res["lift"] = res["lift"].round(2)
    print(f"P(>= {abs(DROP):.0%} drawdown from today's close within {FWD} trading days), {len(rows['all days (base rate)'])} ETFs")
    print(res.to_string(index=False))
    np.seterr(all="ignore")


if __name__ == "__main__":
    main()
