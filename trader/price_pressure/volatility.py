"""Next-hour large-move (volatility) probability model.

Predicts P(|next hourly log return| > trailing 140-bar standard deviation). It says nothing
about direction. Features are wave, volatility and statistical states of completed bars only.
"""

import json
import pickle
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import log_loss, roc_auc_score

from .data import read_prices
from .hourly_ml import design
from .hybrid_miner import COLUMNS, build_dataset, stat_states
from .wave_miner import wave_states

SIGMA_WINDOW = 140
FORMAT_VERSION = 1

SECTORS = {
    "technology": ["AAPL", "MSFT", "NVDA", "CSCO", "ORCL", "AMD", "ADBE"],
    "communication": ["GOOG", "META", "DIS", "VZ", "T", "NFLX"],
    "consumer_discretionary": ["AMZN", "HD", "MCD", "NKE", "SBUX"],
    "consumer_staples": ["WMT", "COST", "PG", "KO", "PEP"],
    "energy": ["XOM", "CVX", "COP", "SLB"],
    "financials": ["JPM", "BAC", "GS", "V"],
    "health_care": ["JNJ", "UNH", "PFE", "LLY", "MRK", "ABT"],
    "industrials": ["CAT", "BA", "HON", "UPS", "GE"],
    "materials": ["LIN", "FCX", "NEM", "DD"],
    "utilities": ["NEE", "DUK", "SO"],
    "real_estate": ["AMT", "PLD"],
}
SECTOR_OF = {symbol: sector for sector, symbols in SECTORS.items() for symbol in symbols}


def make_model():
    return HistGradientBoostingClassifier(
        max_depth=2, learning_rate=0.04, max_iter=150, l2_regularization=10.0, random_state=1
    )


def labelled(table):
    sigma = table.groupby("instrument").target_return.transform(
        lambda s: s.shift(1).rolling(SIGMA_WINDOW).std()
    )
    label = (table.target_return.abs() > sigma).astype(int)
    return label, sigma.notna()


def load_table(data_dir):
    table = build_dataset(sorted(Path(data_dir).glob("*.csv")))
    table = table.sort_values(["date", "instrument", "session_hour"]).reset_index(drop=True)
    table["sector"] = table.instrument.map(SECTOR_OF).fillna("other")
    return table


def train(data_dir, output):
    table = load_table(data_dir)
    label, valid = labelled(table)
    features = design(table)
    fitted = make_model().fit(features[valid], label[valid])
    hour_rate = label[valid].groupby(table.session_hour[valid]).mean()
    bundle = {
        "version": FORMAT_VERSION,
        "model": fitted,
        "columns": list(features.columns),
        "hour_rate": {int(k): float(v) for k, v in hour_rate.items()},
        "base_rate": float(label[valid].mean()),
        "trained_rows": int(valid.sum()),
        "trained_through": str(table.date.max().date()),
        "instruments": sorted(table.instrument.unique()),
    }
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("wb") as handle:
        pickle.dump(bundle, handle)
    return {key: value for key, value in bundle.items() if key != "model"} | {"output": str(output)}


def next_bar(last):
    """Timestamp of the next regular-session hourly bar (weekends skipped, holidays are not)."""
    local = pd.Timestamp(last).tz_convert("America/New_York")
    if local.hour >= 15:
        following = (local + pd.Timedelta(days=1)).normalize() + pd.Timedelta(hours=9, minutes=30)
        while following.weekday() >= 5:
            following += pd.Timedelta(days=1)
    else:
        following = local + pd.Timedelta(hours=1)
    return following.tz_convert("UTC")


def next_bar_features(raw, name):
    last = raw.iloc[-1]
    stamp = next_bar(last.timestamp)
    # Placeholder bar: every feature for it is built from completed bars only.
    pending = pd.DataFrame(
        {
            "timestamp": [stamp],
            "open": [last.close],
            "high": [last.close],
            "low": [last.close],
            "close": [last.close],
        }
    )
    extended = pd.concat([raw[pending.columns], pending], ignore_index=True)
    frame = wave_states(extended)
    frame = pd.concat([frame, stat_states(extended, frame)], axis=1)
    frame.insert(0, "instrument", name)
    row = frame.iloc[[-1]]
    if row[COLUMNS].isna().any(axis=1).iloc[0]:
        raise ValueError(f"{name}: not enough history for the feature windows.")
    row = row.assign(up=0)
    row[[*COLUMNS, "session_hour"]] = row[[*COLUMNS, "session_hour"]].astype(int)
    return row, stamp


def predict(model_path, csv_paths):
    with Path(model_path).open("rb") as handle:
        bundle = pickle.load(handle)
    rows = []
    for path in map(Path, csv_paths):
        raw = read_prices(path, "hourly")
        if len(raw) < 400:
            raise ValueError(f"{path.name}: need at least 400 hourly bars.")
        last = raw.iloc[-1]
        row, stamp = next_bar_features(raw, path.stem)
        features = design(row).reindex(columns=bundle["columns"], fill_value=0.0)
        probability = float(bundle["model"].predict_proba(features)[0, 1])
        hour = int(row.session_hour.iloc[0])
        sigma = float(np.log(raw.close).diff().tail(SIGMA_WINDOW).std())
        base = bundle["hour_rate"].get(hour, bundle["base_rate"])
        rows.append(
            {
                "symbol": path.stem,
                "last_completed_bar": str(last.timestamp),
                "next_bar_start": str(stamp),
                "session_hour": hour + 1,
                "large_move_probability": round(probability, 4),
                "typical_probability_this_hour": round(base, 4),
                "regime": "elevated"
                if probability > base + 0.05
                else "subdued"
                if probability < base - 0.05
                else "typical",
                "large_move_threshold_pct": round(100 * sigma, 3),
            }
        )
    return {
        "event": "|next hourly return| exceeds trailing 140-bar standard deviation",
        "direction": "not predicted",
        "model_trained_through": bundle["trained_through"],
        "predictions": rows,
    }


def fit_predict_fold(table, features, label, valid, start, kind):
    end = start + pd.DateOffset(months=3)
    before = (table.date < start - pd.Timedelta(days=7)) & valid
    test = (table.date >= start) & (table.date < end) & valid
    if test.sum() < 200 or before.sum() < 5000:
        return None
    if kind == "hour_only":
        hours = pd.get_dummies(table.session_hour, prefix="hour").astype(float)
        fitted = LogisticRegression(C=10.0, max_iter=200).fit(hours[before], label[before])
        p = fitted.predict_proba(hours[test])[:, 1]
    else:
        fitted = make_model().fit(features[before], label[before])
        p = fitted.predict_proba(features[test])[:, 1]
    part = table.loc[test, ["date", "instrument", "sector", "session_hour"]].copy()
    part["y"] = label[test].to_numpy()
    part["p"] = p
    part["base"] = float(label[before].mean())
    return part


def summarize(frame):
    y, p, base = frame.y.to_numpy(), frame.p.to_numpy(), frame.base.to_numpy()
    loss = log_loss(y, np.clip(p, 1e-6, 1 - 1e-6))
    reference = log_loss(y, np.clip(base, 1e-6, 1 - 1e-6))
    top = p >= np.quantile(p, 0.8)
    bottom = p <= np.quantile(p, 0.2)
    return {
        "rows": len(frame),
        "auc": float(roc_auc_score(y, p)),
        "log_loss_gain_vs_base_rate": float(reference - loss),
        "large_move_rate_top_quintile": float(y[top].mean()),
        "large_move_rate_bottom_quintile": float(y[bottom].mean()),
    }


def block_bootstrap_gain(first, second):
    """Per-date log-loss gain of `first` over `second` with a 5-date block bootstrap."""

    def per_row(frame):
        p = np.clip(frame.p.to_numpy(), 1e-6, 1 - 1e-6)
        return -(frame.y.to_numpy() * np.log(p) + (1 - frame.y.to_numpy()) * np.log(1 - p))

    gains = (
        pd.DataFrame({"date": second.date.to_numpy(), "gain": per_row(second) - per_row(first)})
        .groupby("date")
        .gain.mean()
        .to_numpy()
    )
    rng = np.random.default_rng(5)
    samples = []
    for _ in range(400):
        starts = rng.integers(0, len(gains) - 4, size=(len(gains) + 4) // 5)
        picks = (starts[:, None] + np.arange(5)).ravel()[: len(gains)]
        samples.append(gains[picks].mean())
    low, high = np.quantile(samples, [0.025, 0.975])
    return [float(gains.mean()), float(low), float(high)]


def evaluate(data_dir, output, first="2024-10-01"):
    table = load_table(data_dir)
    label, valid = labelled(table)
    features = design(table)
    results = {}
    for kind in ("boosted", "hour_only"):
        parts = [
            fit_predict_fold(table, features, label, valid, start, kind)
            for start in pd.date_range(first, table.date.max(), freq="3MS")
        ]
        results[kind] = pd.concat([part for part in parts if part is not None], ignore_index=True)
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    results["boosted"].to_csv(output / "predictions_boosted.csv", index=False)
    boosted, hour_only = results["boosted"], results["hour_only"]
    report = {
        "instruments": int(table.instrument.nunique()),
        "boosted": summarize(boosted),
        "hour_only_benchmark": summarize(hour_only),
        "log_loss_gain_over_hour_only": block_bootstrap_gain(boosted, hour_only),
        "by_sector": {
            sector: summarize(group) | {"instruments": int(group.instrument.nunique())}
            for sector, group in boosted.groupby("sector")
        },
        "by_session_hour": {
            int(hour) + 1: summarize(group) for hour, group in boosted.groupby("session_hour")
        },
    }
    (output / "report.json").write_text(json.dumps(report, indent=2, allow_nan=False))
    return report
