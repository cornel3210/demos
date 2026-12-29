import json

import numpy as np
import pandas as pd
import pytest

from price_pressure.burst import BurstConfig
from price_pressure.event_pipeline import predict_event, prepare_events, train_events
from price_pressure.event_sessions import event_schedules, forecast_schedule, hourly_calendar
from price_pressure.events import (
    EventConfig,
    event_targets,
    extract_events,
    hazard_distribution,
    risk_rows,
    survival_nll,
)
from price_pressure.trend import QUANTIZED_TREND_FEATURE_NAMES


def episode(deep=False, direction=1):
    closes = np.full(60, 100.0)
    closes[20:24] = [104, 100.8 if deep else 103, 104.3, 99.5]
    if direction == -1:
        closes = 200 - closes
    frame = pd.DataFrame(
        {
            "timestamp": pd.bdate_range("2020-01-01", periods=len(closes), tz="UTC"),
            "close": closes,
            "atr": 1.0,
        }
    )
    values = np.zeros((len(frame), len(QUANTIZED_TREND_FEATURE_NAMES)), dtype=np.float32)
    indices = {name: i for i, name in enumerate(QUANTIZED_TREND_FEATURE_NAMES)}
    extreme = closes[20]
    for i in range(20, 24):
        if direction * (closes[i] - extreme) > 0:
            extreme = closes[i]
        leg = direction * (extreme - closes[19])
        pullback = direction * (extreme - closes[i])
        for name, value in {
            "burst_context_known": 1,
            "burst_direction": direction,
            "burst_age_fraction": (i - 19) / 20,
            "pullback_size_atr": pullback,
            "pullback_retracement_ratio": pullback / leg,
        }.items():
            values[i, indices[name]] = value
    return values, frame


@pytest.mark.parametrize("direction", [1, -1])
def test_event_is_causal_once_per_episode_and_barriers_are_frozen(direction):
    values, frame = episode(direction=direction)
    features, records = extract_events(values, frame, EventConfig(lookback=21), BurstConfig())
    assert records["origin"].tolist() == [21]
    assert records["continuation_level"].iloc[0] == pytest.approx(
        104.25 if direction == 1 else 95.75
    )
    assert records["reversal_level"].iloc[0] == pytest.approx(99.75 if direction == 1 else 100.25)
    outcome, duration = event_targets(frame, records, 4)
    assert outcome.tolist() == [1]
    assert duration.tolist() == [1]
    altered = frame.copy()
    altered.loc[22:, "atr"] = 10000
    np.testing.assert_array_equal(event_targets(altered, records, 4), (outcome, duration))
    altered.loc[22:, "close"] *= 2
    new_features, new_records = extract_events(
        values, altered, EventConfig(lookback=21), BurstConfig()
    )
    np.testing.assert_array_equal(features, new_features)
    pd.testing.assert_frame_equal(records, new_records)


def test_too_deep_first_pullback_is_not_deferred_until_a_later_recovery():
    values, frame = episode(deep=True)
    vectors, records = extract_events(values, frame, EventConfig(lookback=21), BurstConfig())
    assert len(vectors) == 0
    assert records.empty


def test_risk_rows_stop_at_resolution_and_survival_likelihood_uses_only_at_risk_steps():
    states = np.array([[2], [4]], dtype=np.int64)
    rows, labels, event_ids = risk_rows(states, np.array([1, 0]), np.array([2, 3]), 3)
    np.testing.assert_array_equal(rows[:, 1], [1, 2, 1, 2, 3])
    np.testing.assert_array_equal(labels, [0, 1, 0, 0, 0])
    np.testing.assert_array_equal(event_ids, [0, 0, 1, 1, 1])
    hazards = np.tile([0.5, 0.3, 0.2], (2, 3, 1))
    assert survival_nll(hazards, np.array([1, 0]), np.array([2, 3])) == pytest.approx(
        (-np.log(0.5 * 0.3) - np.log(0.5**3)) / 2
    )
    probabilities, incidence, _ = hazard_distribution(hazards)
    np.testing.assert_allclose(probabilities.sum(axis=-1), 1)
    assert (np.diff(probabilities[..., 0], axis=1) <= 0).all()
    assert (np.diff(probabilities[..., 1:], axis=1) >= 0).all()
    np.testing.assert_allclose(probabilities[:, -1, 1:], incidence.sum(axis=1))


def synthetic_prices(seed, length=2500):
    rng = np.random.default_rng(seed)
    close = 100 * np.exp(np.cumsum(rng.normal(0, 0.008, length)))
    return pd.DataFrame(
        {
            "timestamp": pd.bdate_range("2010-01-01", periods=length, tz="UTC"),
            "open": close * 0.999,
            "high": close * 1.006,
            "low": close * 0.994,
            "close": close,
        }
    )


def test_hourly_schedule_has_open_close_partial_bars_holidays_and_no_future_quote_inputs():
    stamps, rows = hourly_calendar("2026-11-23", "2026-11-30")
    monday = stamps.tz_convert("America/New_York").date == pd.Timestamp("2026-11-23").date()
    assert monday.sum() == 7
    assert (rows[monday, 4] * 30).tolist() == [60] * 6 + [30]
    assert rows[monday, 3].tolist() == list(range(7))
    assert local_hours(stamps[monday]) == [
        "09:30",
        "10:30",
        "11:30",
        "12:30",
        "13:30",
        "14:30",
        "15:30",
    ]
    assert rows[monday, 1].sum() == rows[monday, 2].sum() == 1
    local = stamps.tz_convert("America/New_York")
    assert not (local.date == pd.Timestamp("2026-11-26").date()).any()
    friday = local.date == pd.Timestamp("2026-11-27").date()
    assert friday.sum() == 4
    assert (rows[friday, 4] * 30).sum() == 210
    assert rows[friday, 7].all()
    assert rows[friday][-1, 2] == 1 and rows[friday][-1, 4] == 1
    origin = stamps[np.flatnonzero(monday)[-1]]
    prediction = forecast_schedule(origin, 24, "hourly")
    assert prediction[0, 0, 1] == 1
    assert prediction[0, 0, 5] == 1
    assert prediction[0, :, 4].sum() * 30 < 24 * 60
    schedules, eligible = event_schedules(stamps, np.array([6]), 24, "hourly")
    assert eligible.tolist() == [True]
    np.testing.assert_array_equal(schedules, prediction)
    missing = stamps.delete(9)
    _, eligible = event_schedules(missing, np.array([6]), 24, "hourly")
    assert eligible.tolist() == [False]


def local_hours(stamps):
    return stamps.tz_convert("America/New_York").strftime("%H:%M").tolist()


def test_event_models_share_purged_splits_and_reproduce_saved_forecasts_without_volume(tmp_path):
    paths = []
    originals = {}
    for name, seed in (("ONE", 13), ("TWO", 17)):
        path = tmp_path / f"{name}.csv"
        originals[name] = synthetic_prices(seed)
        originals[name].to_csv(path, index=False)
        paths.append(path)
    config = EventConfig(
        lookback=21, pullback_fraction=0.1, min_pullback_atr=0.1, max_pullback_fraction=0.95
    )
    burst = BurstConfig(burst_window=6, burst_atr=0.3, burst_speed_ratio=0.7)
    data = prepare_events(paths, "daily", [2, 6], config, burst)
    for previous, following in (
        ("train", "validation"),
        ("validation", "calibration"),
        ("calibration", "test"),
    ):
        assert data.records.iloc[data.splits[previous]]["last_target"].max() < (
            data.records.iloc[data.splits[following]]["timestamp"].min()
        )
    run = tmp_path / "events"
    report = train_events(
        paths,
        "daily",
        run,
        [2, 6],
        config,
        burst,
        nn_widths=(8,),
        tree_iterations=(5,),
        nn_epochs=2,
    )
    assert report["models"]["nn"]["width"] == 8
    assert report["models"]["boosted"]["iterations"] == 5
    assert set(report["test"]) == {"nn", "boosted"}
    metadata = json.loads((run / "metadata.json").read_text())
    assert metadata["quantizer"]["bins"] == 6
    assert metadata["config"]["lookback"] == 21
    recorded = pd.read_csv(run / "test_predictions.csv")
    last = recorded.iloc[-1]
    source = originals[last["instrument"]]
    cutoff = pd.to_datetime(last["timestamp"], utc=True)
    csv = tmp_path / "CURRENT.csv"
    source.loc[source["timestamp"] <= cutoff].to_csv(csv, index=False)
    for backend in ("nn", "boosted"):
        forecast = predict_event(csv, run, backend)
        assert forecast["eligible"]
        for item in forecast["forecasts"]:
            h = item["horizon_bars"]
            np.testing.assert_allclose(
                list(item["probabilities"].values()),
                [
                    last[f"{backend}_p_{name}_{h}"]
                    for name in ("unresolved", "continuation", "reversal")
                ],
                rtol=1e-6,
                atol=1e-6,
            )
        with_volume = pd.read_csv(csv)
        with_volume["volume"] = -1e30
        with_volume.to_csv(csv, index=False)
        assert predict_event(csv, run, backend) == forecast
    source.loc[source["timestamp"] <= cutoff + pd.Timedelta(days=4)].to_csv(csv, index=False)
    # A separate prediction call remains explicit about whether the latest bar qualifies.
    latest = predict_event(csv, run)
    assert isinstance(latest["eligible"], bool)
    if not latest["eligible"]:
        assert "reason" in latest and "forecasts" not in latest
