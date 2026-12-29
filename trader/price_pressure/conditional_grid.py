"""Full grid of conditional probabilities:
P(drawdown >=10% / >=20% within 60d | ext200>x & ext100>y & ext50>z & ext20>k)."""

import itertools
import warnings

import numpy as np
import pandas as pd

from price_pressure.signal_screen import load

warnings.filterwarnings("ignore")
N = 60
X200 = (0, 20, 40, 60)
Y100 = (0, 15, 30, 45)
Z50 = (0, 10, 20, 30)
K20 = (0, 5, 10, 15)


def main():
    data, _ = load()
    c = data["Close"]
    c = c[c.index >= "2018-01-01"]
    ext = {w: ((c / c.rolling(w).mean() - 1) * 100).values for w in (20, 50, 100, 200)}
    fmin = c[::-1].shift(1).rolling(N, min_periods=N).min()[::-1]
    dd = (fmin / c - 1).values
    ok = ~np.isnan(dd) & ~np.isnan(ext[200])
    h1 = np.repeat((c.index < c.index[len(c) // 2])[:, None], c.shape[1], 1)
    rows = []
    b = dd[ok]
    rows.append(dict(x200=None, y100=None, z50=None, k20=None, n=len(b), P10=(b <= -0.1).mean(), P20=(b <= -0.2).mean()))
    for x, y, z, k in itertools.product(X200, Y100, Z50, K20):
        m = ok & (ext[200] > x) & (ext[100] > y) & (ext[50] > z) & (ext[20] > k)
        d = dd[m]
        if len(d) < 100:
            continue
        r = dict(x200=x, y100=y, z50=z, k20=k, n=len(d), P10=(d <= -0.1).mean(), P20=(d <= -0.2).mean())
        for h, hm in (("H1", h1), ("H2", ~h1)):
            dh = dd[m & hm]
            r[f"P10_{h}"] = (dh <= -0.1).mean() if len(dh) >= 50 else np.nan
            r[f"P20_{h}"] = (dh <= -0.2).mean() if len(dh) >= 50 else np.nan
            r[f"n_{h}"] = len(dh)
        rows.append(r)
    df = pd.DataFrame(rows)
    df.to_csv("runs/conditional_grid.csv", index=False)
    pd.set_option("display.width", 250)
    pd.set_option("display.max_rows", 500)
    print(df.round(3).to_string(index=False))


if __name__ == "__main__":
    main()
