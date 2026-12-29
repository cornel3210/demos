"""Daily BUY / HOLD / SELL signals from the tested 200-day trend rule.

Rule (fixed, backtested in strategy_sim.py): hold a stock while its close is above its 200-day
moving average, otherwise be in cash. Equal capital per stock in the universe, so cash is the
share of stocks below their average. Decide at the close, trade at the next open or close.
Research output, not financial advice: the backtest shows lower drawdown, not extra return.
"""

import sys
from pathlib import Path

import pandas as pd

WINDOW = 200


def main(data_dir="data/sector_universe/daily", as_of=None):
    import yfinance as yf

    tickers = sorted(p.stem for p in Path(data_dir).glob("*.csv"))
    raw = yf.download(tickers + ["SPY"], period="2y", auto_adjust=True, progress=False)
    close = raw["Close"].dropna(axis=1, thresh=WINDOW + 5).ffill()
    if as_of:
        close = close[close.index <= pd.Timestamp(as_of)]
    ma = close.rolling(WINDOW).mean()
    above = close > ma
    prev = above.shift(1, fill_value=False)
    stocks = [t for t in close.columns if t != "SPY"]

    last = pd.DataFrame(
        {
            "close": close.iloc[-1],
            "ma200": ma.iloc[-1],
            "dist%": 100 * (close.iloc[-1] / ma.iloc[-1] - 1),
            "above": above.iloc[-1],
            "was_above": prev.iloc[-1],
        }
    ).loc[stocks]
    last["signal"] = "HOLD (in cash)"
    last.loc[last["above"] & last["was_above"], "signal"] = "HOLD (long)"
    last.loc[last["above"] & ~last["was_above"], "signal"] = "BUY"
    last.loc[~last["above"] & last["was_above"], "signal"] = "SELL"

    print(f"As of close {close.index[-1].date()}  ({len(stocks)} stocks)")
    print(
        f"Target exposure: {100 * last['above'].mean():.0f}% invested "
        f"(equal weight {100 / len(stocks):.1f}% per stock above its {WINDOW}-day average)"
    )
    print(f"SPY vs its average: {100 * (close['SPY'].iloc[-1] / ma['SPY'].iloc[-1] - 1):+.1f}%\n")
    for kind in ("BUY", "SELL"):
        picked = last[last["signal"] == kind]
        print(f"{kind} today: {', '.join(picked.index) if len(picked) else '-'}")
    print()
    print(last.sort_values("dist%", ascending=False).round(2).to_string())


if __name__ == "__main__":
    main(*sys.argv[1:])
