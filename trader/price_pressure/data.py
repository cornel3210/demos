import json
import time
from pathlib import Path

import numpy as np
import pandas as pd

PRICE_COLUMNS = ["open", "high", "low", "close"]
FEATURE_NAMES = ["return", "gap", "body", "range", "close_location", "volatility_20"]


def validate_prices(frame: pd.DataFrame) -> pd.DataFrame:
    frame = frame.copy()
    frame.columns = [str(column).lower() for column in frame.columns]
    required = ["timestamp", *PRICE_COLUMNS]
    missing = set(required) - set(frame.columns)
    if missing:
        raise ValueError(f"Missing columns: {sorted(missing)}")
    frame = frame[required]
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True, errors="raise")
    if frame["timestamp"].isna().any():
        raise ValueError("Timestamps must not be missing.")
    if frame["timestamp"].duplicated().any():
        raise ValueError("Duplicate timestamps are not allowed.")
    if not frame["timestamp"].is_monotonic_increasing:
        raise ValueError("Prices must be in strictly increasing timestamp order.")
    prices = frame[PRICE_COLUMNS].to_numpy(dtype=np.float64)
    if not np.isfinite(prices).all() or (prices <= 0).any():
        raise ValueError("OHLC prices must be finite and positive; missing rows are not filled.")
    frame[PRICE_COLUMNS] = prices
    tolerance = 8 * np.finfo(np.float64).eps * prices.max(axis=1)
    if (prices[:, 1] < prices.max(axis=1) - tolerance).any() or (
        prices[:, 2] > prices.min(axis=1) + tolerance
    ).any():
        raise ValueError("Invalid OHLC bounds.")
    return frame.reset_index(drop=True)


def check_frequency(frame: pd.DataFrame, frequency: str) -> None:
    differences = frame["timestamp"].diff().dropna().dt.total_seconds()
    if differences.empty:
        raise ValueError("At least two price bars are required.")
    median = float(differences.median())
    if frequency == "daily" and median < 20 * 3600:
        raise ValueError("Daily mode requires daily bars, not intraday prices.")
    if frequency == "hourly" and not 30 * 60 <= median <= 90 * 60:
        raise ValueError(
            "Hourly mode requires hourly bars; daily data cannot supply hourly labels."
        )


def read_prices(path: str | Path, frequency: str) -> pd.DataFrame:
    frame = validate_prices(pd.read_csv(path))
    check_frequency(frame, frequency)
    return frame


def download_prices(symbol: str, frequency: str, output: Path, period: str | None) -> dict:
    import yfinance as yf

    interval = "1d" if frequency == "daily" else "1h"
    period = period or ("10y" if frequency == "daily" else "730d")
    raw = yf.download(
        symbol,
        period=period,
        interval=interval,
        auto_adjust=True,
        progress=False,
        threads=False,
        multi_level_index=False,
    )
    if raw.empty:
        raise ValueError("Provider returned no prices. Check the symbol, period, and connectivity.")
    frame = raw.reset_index()
    frame = frame.rename(columns={frame.columns[0]: "timestamp"})
    # Yahoo can expose the current, unfinished bar. Exclude it conservatively.
    stamps = pd.to_datetime(frame["timestamp"], utc=True)
    now = pd.Timestamp.now(tz="UTC")
    if frequency == "daily":
        frame = frame.loc[stamps.dt.date < now.date()]
    else:
        frame = frame.loc[stamps + pd.Timedelta(hours=1) <= now]
    empty_prices = frame[["Open", "High", "Low", "Close"]].isna().all(axis=1)
    excluded = frame.loc[empty_prices, "timestamp"].astype(str).tolist()
    frame = frame.loc[~empty_prices]
    frame = validate_prices(frame)
    check_frequency(frame, frequency)
    output.parent.mkdir(parents=True, exist_ok=True)
    frame.to_csv(output, index=False)
    summary = {
        "symbol": symbol,
        "frequency": frequency,
        "rows": len(frame),
        "first_timestamp": str(frame["timestamp"].iloc[0]),
        "last_timestamp": str(frame["timestamp"].iloc[-1]),
        "output": str(output),
        "source": "Yahoo Finance via yfinance; adjusted OHLC, regular session",
        "excluded_provider_bars_without_any_prices": excluded,
        "machine_precision_bound_discrepancies": int(
            (
                (frame["high"] < frame[PRICE_COLUMNS].max(axis=1))
                | (frame["low"] > frame[PRICE_COLUMNS].min(axis=1))
            ).sum()
        ),
    }
    output.with_suffix(".metadata.json").write_text(
        json.dumps(summary, indent=2) + "\n", encoding="utf-8"
    )
    return summary


def download_many(
    symbols: list[str], frequency: str, output: Path, period: str | None = None
) -> dict:
    if not symbols or len(set(symbols)) != len(symbols):
        raise ValueError("Supply a nonempty list of unique symbols.")
    if any(
        not symbol or any(char not in "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-^=" for char in symbol)
        for symbol in symbols
    ):
        raise ValueError("Symbols may contain uppercase letters, digits, dot, hyphen, ^, or =.")
    output.mkdir(parents=True, exist_ok=True)
    summary = {"frequency": frequency, "downloads": [], "failures": []}
    for symbol in symbols:
        for attempt in range(2):
            try:
                result = download_prices(symbol, frequency, output / f"{symbol}.csv", period)
                summary["downloads"].append(result)
                break
            except (ValueError, OSError) as error:
                if attempt == 0:
                    time.sleep(2)
                else:
                    summary["failures"].append({"symbol": symbol, "error": str(error)})
    (output / "download_manifest.json").write_text(
        json.dumps(summary, indent=2) + "\n", encoding="utf-8"
    )
    return summary


def make_features(frame: pd.DataFrame) -> tuple[np.ndarray, pd.DataFrame]:
    close = frame["close"]
    returns = np.log(close / close.shift(1))
    spread = frame["high"] - frame["low"]
    features = pd.DataFrame(
        {
            "return": returns,
            "gap": np.log(frame["open"] / close.shift(1)),
            "body": np.log(close / frame["open"]),
            "range": np.log(frame["high"] / frame["low"]),
            "close_location": (close - frame["low"]).div(spread.where(spread > 0)) - 0.5,
            "volatility_20": returns.rolling(20, min_periods=20).std(),
        }
    )
    features.loc[spread == 0, "close_location"] = 0.0
    # The first 20 observations are the causal rolling-feature warmup.
    values = features.iloc[20:].to_numpy(dtype=np.float32)
    if not np.isfinite(values).all():
        raise ValueError("Feature construction produced nonfinite values.")
    return values, frame.iloc[20:].reset_index(drop=True)
