"""Does price retrace part of a big move, and does the retracement scale with move size?

For the run ending at bar t, the retracement is the farthest the next 3 bars' high/low travels
back against the run, as a fraction of the run's move and in sigma. Compared across size buckets.
"""

import sys
from pathlib import Path

import numpy as np
import pandas as pd

from price_pressure.big_moves import stock_frame

BUCKETS = [(0, 0.5), (0.5, 1), (1, 2), (2, 3), (3, 99)]


def main(data_dir, frequency):
    table = pd.concat(
        [stock_frame(p, frequency) for p in sorted(Path(data_dir).glob("*.csv"))],
        ignore_index=True,
    )
    table = table[table.dir != 0].dropna(subset=["up_exc", "down_exc"])
    move_sigma = table["size"] * np.sqrt(table.length)
    against = np.where(table.dir > 0, table.down_exc, table.up_exc)
    withrun = np.where(table.dir > 0, table.up_exc, table.down_exc)
    table = table.assign(move=move_sigma, against=against, withrun=withrun)
    table["frac"] = table.against / table.move
    print(f"{frequency}: {len(table)} events, retracement measured over the next 3 bars")
    print(
        "size(sigma)    n   median pullback(sigma)  P(>=25% of move) P(>=50%) P(>=100%)"
        "  median with-run(sigma)"
    )
    for low, high in BUCKETS:
        sub = table[(table["size"] >= low) & (table["size"] < high)]
        if len(sub) < 50:
            continue
        print(
            f"{low:g}-{high:g}  {len(sub):7d}   {sub.against.median():6.2f}"
            f"   {100 * (sub.frac >= 0.25).mean():12.1f}% {100 * (sub.frac >= 0.5).mean():8.1f}%"
            f" {100 * (sub.frac >= 1).mean():8.1f}%   {sub.withrun.median():8.2f}"
        )
    for length in (1, 2, 3):
        sub = table[(table.length == length) & (table["size"] >= 2)]
        print(
            f"run={length} size>=2: n={len(sub)} median pullback {sub.against.median():.2f} sigma, "
            f"median continuation {sub.withrun.median():.2f} sigma, "
            f"pullback>=50% of move {100 * (sub.frac >= 0.5).mean():.1f}%"
        )


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
