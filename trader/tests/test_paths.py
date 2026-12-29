import numpy as np
import pandas as pd
import pytest

from price_pressure.candle_states import symbolic_bars
from price_pressure.event_sessions import hourly_calendar
from price_pressure.monday_context import MONDAY_NAMES, MondayContext
from price_pressure.monday_research import fit_monday_research, pattern_predictions
from price_pressure.path_features import PathData, SessionProfiles, market_grid, prepare_paths
from price_pressure.path_models import movement_tokens
from price_pressure.path_pipeline import (
    baseline_predictions,
    fit_baseline,
    predict_path,
    train_paths,
)
from price_pressure.quantization import FeatureQuantizer
from price_pressure.scaling import FeatureScaler
from price_pressure.weekly_context import WeeklyContext, weekly_names


@pytest.mark.parametrize(
    "closed,step",
    [
        (98.0, 0),
        (99.0, 1),
        (99.5, 2),
        (100.01, 3),
        (100.5, 4),
        (101.0, 5),
        (102.0, 6),
    ],
)
def test_stair_symbols_are_causal_and_scale_invariant(closed, step):
    frame = pd.DataFrame(
        {
            "open": np.full(40, 100.0),
            "close": np.full(40, 100.0),
            "high": np.full(40, 100.5),
            "low": np.full(40, 99.5),
        }
    )
    frame.loc[20, "close"] = closed
    frame.loc[20, "high"] = max(closed, 100) + 0.1
    frame.loc[20, "low"] = min(closed, 100) - 0.1
    original, known = symbolic_bars(frame)
    assert known[20] and original[20, 0] == step
    frame.loc[21:, ["open", "high", "low", "close"]] *= 3
    np.testing.assert_array_equal(original[:21], symbolic_bars(frame)[0][:21])
    frame[["open", "high", "low", "close"]] *= 7
    np.testing.assert_array_equal(original[:21], symbolic_bars(frame)[0][:21])


def test_qualitative_states_are_not_refitted_as_continuous_quantile_bins():
    names = ["step_state", "body_direction", "spread_bucket"]
    values = np.column_stack([np.arange(7), [-1, -1, -1, 0, 1, 1, 1], np.arange(7) % 3])
    scaler = FeatureScaler.fit(values, names)
    quantizer = FeatureQuantizer.fit(scaler.transform(values), names)
    expected = values.copy()
    expected[:, 1] += 1
    np.testing.assert_array_equal(quantizer.transform(scaler.transform(values)), expected)
    restored = FeatureQuantizer.restore(quantizer.metadata())
    np.testing.assert_array_equal(restored.transform(scaler.transform(values)), expected)


def test_categorical_baseline_conditions_on_both_weekday_and_session_hour():
    count = 256
    timing = np.tile([[[1, 0, 0, 1, 2, 0, 0, 0], [2, 0, 0, 1, 2, 0, 0, 0]]], (count, 1, 1))
    groups = np.repeat(np.arange(4), 64)
    timing[:, :, 6] = (groups // 2)[:, None]
    timing[:, :, 3] = (1 + groups % 2)[:, None]
    targets = np.zeros((count, 2, 3), dtype=int)
    targets[:, :, 0] = np.array([4, 2, 1, 5])[groups, None]
    valid = np.ones((count, 2), dtype=bool)
    updates = np.zeros(count, dtype=bool)
    recent = np.full((count, 2), 3, dtype=int)
    baseline = fit_baseline(targets, valid, timing, updates, recent)
    probabilities = baseline_predictions(baseline, timing, updates, recent)
    np.testing.assert_array_equal(probabilities[0].argmax(axis=-1), targets[:, :, 0])


def prices(hourly=False, seed=12, end="2021-10-29"):
    if hourly:
        stamps, _ = hourly_calendar("2020-01-02", end)
    else:
        stamps = pd.bdate_range("2010-01-01", periods=1800, tz="UTC")
        calendar, _, _, _ = market_grid(stamps, "daily")
        stamps = calendar[(calendar >= stamps[0]) & (calendar <= stamps[-1])]
    rng = np.random.default_rng(seed)
    close = 100 * np.exp(np.cumsum(rng.normal(0.00005, 0.006, len(stamps))))
    opened = np.r_[100, close[:-1]] * np.exp(rng.normal(0, 0.001, len(stamps)))
    return pd.DataFrame(
        {
            "timestamp": stamps,
            "open": opened,
            "high": np.maximum(opened, close) * 1.002,
            "low": np.minimum(opened, close) * 0.998,
            "close": close,
        }
    )


def test_completed_profiles_and_current_day_features_do_not_use_future_hourly_prices():
    frame = prices(True)
    calendar, timing, _, ends = market_grid(frame["timestamp"], "hourly")
    origin = 1500
    first = SessionProfiles(frame, calendar, timing, ends).snapshot(frame["timestamp"].iloc[origin])
    changed = frame.copy()
    changed.loc[origin + 1 :, ["open", "high", "low", "close"]] *= 1.5
    second = SessionProfiles(changed, calendar, timing, ends).snapshot(
        frame["timestamp"].iloc[origin]
    )
    assert first is not None
    np.testing.assert_array_equal(first, second)
    closing = np.flatnonzero(timing[:, 2] == 1)
    location = next(i for i in closing if calendar[i] >= frame["timestamp"].iloc[origin])
    stamp = calendar[location]
    opening_snapshot = SessionProfiles(frame, calendar, timing, ends).snapshot(
        stamp, opening_price=123.0
    )
    altered = frame.copy()
    altered.loc[altered["timestamp"] > stamp, ["high", "low", "close"]] *= 2
    np.testing.assert_array_equal(
        opening_snapshot,
        SessionProfiles(altered, calendar, timing, ends).snapshot(stamp, opening_price=123.0),
    )


def test_weekly_context_is_causal_and_recognizes_holiday_shortened_week_ends():
    frame = prices(True)
    calendar, timing, minutes, ends = market_grid(frame["timestamp"], "hourly")
    context = WeeklyContext(frame, "hourly", calendar, timing, minutes, ends)
    local_dates = calendar.tz_convert("America/New_York").date
    locations = np.flatnonzero(local_dates == pd.Timestamp("2020-07-02").date())
    stamp = calendar[locations[-1]]
    original = context.snapshot(stamp)
    assert original is not None
    names = weekly_names("hourly")
    assert original[names.index("calendar_week_source_closing_bar_known")] == 1
    changed = frame.copy()
    changed.loc[changed["timestamp"] > stamp, ["open", "high", "low", "close"]] *= 3
    np.testing.assert_array_equal(
        original, WeeklyContext(changed, "hourly", calendar, timing, minutes, ends).snapshot(stamp)
    )
    midweek = pd.Timestamp("2020-07-01 11:30", tz="America/New_York").tz_convert("UTC")
    changed = frame.copy()
    changed.loc[changed["timestamp"] > midweek, ["open", "high", "low", "close"]] *= 3
    np.testing.assert_array_equal(
        context.snapshot(midweek),
        WeeklyContext(changed, "hourly", calendar, timing, minutes, ends).snapshot(midweek),
    )
    monday = pd.Timestamp("2020-07-06 09:30", tz="America/New_York").tz_convert("UTC")
    monday_vector = context.snapshot(monday)
    assert monday_vector is not None
    prefix = len(names) - 5
    np.testing.assert_array_equal(original[:prefix], monday_vector[:prefix])
    assert monday_vector[names.index("calendar_week_source_closing_bar_known")] == 0
    assert monday_vector[names.index("calendar_week_current_elapsed_fraction")] < 0.1


def test_missing_old_bar_does_not_block_models_using_zero_or_five_day_profiles():
    frame = prices(True)
    missing = pd.Timestamp("2020-06-24 12:30", tz="America/New_York").tz_convert("UTC")
    frame = frame.loc[frame["timestamp"] != missing]
    calendar, timing, minutes, ends = market_grid(frame["timestamp"], "hourly")
    local = calendar.tz_convert("America/New_York")
    stamp = calendar[np.flatnonzero(local.date == pd.Timestamp("2020-07-02").date())[-1]]
    observed = SessionProfiles(frame, calendar, timing, ends, available_day_atr=True)
    assert observed.snapshot(stamp, required_days=0) is not None
    assert np.isfinite(observed.snapshot(stamp, required_days=0)).all()
    assert observed.snapshot(stamp, required_days=5) is not None
    assert observed.snapshot(stamp, required_days=22) is None
    assert SessionProfiles(frame, calendar, timing, ends).snapshot(stamp, required_days=0) is None
    assert (
        WeeklyContext(frame, "hourly", calendar, timing, minutes, ends).snapshot(stamp) is not None
    )


@pytest.mark.parametrize(
    "frequency,scope",
    [("daily", "all"), ("hourly", "all"), ("daily", "monday"), ("hourly", "monday")],
)
def test_rolling_forecasts_replay_and_update_from_actual_data(tmp_path, frequency, scope):
    paths, originals = [], {}
    instruments = (
        [(f"STOCK{i}", 12 + i) for i in range(10 if frequency == "hourly" else 3)]
        if scope == "monday"
        else [("ONE", 12), ("TWO", 17)]
    )
    for name, seed in instruments:
        frame = prices(
            frequency == "hourly",
            seed,
            "2022-10-28" if scope == "monday" else "2021-10-29",
        )
        path = tmp_path / f"{name}.csv"
        frame.to_csv(path, index=False)
        paths.append(path)
        originals[name] = frame
    data = prepare_paths(paths, frequency, 149, scope)
    for row in (0, len(data.records) // 2, len(data.records) - 1):
        record = data.records.iloc[row]
        raw = originals[record["instrument"]]
        origin = int(
            np.flatnonzero(raw["timestamp"] == pd.to_datetime(record["data_timestamp"], utc=True))[
                0
            ]
        )
        symbols, known = symbolic_bars(raw)
        assert known[origin]
        assert data.features[row, data.names.index("step_state")] == symbols[origin, 0]
        local = (
            record["data_timestamp"].tz_convert("America/New_York")
            if frequency == "hourly"
            else record["data_timestamp"]
        )
        assert data.features[row, data.names.index("origin_weekday_bucket")] == local.weekday()
        if scope == "monday":
            assert data.valid.shape[1] == 1 and data.valid.all()
            assert (data.timing[:, 0, 6] == 0).all()
            assert not data.records["opening_update"].any()
            if frequency == "hourly":
                assert (data.timing[:, 0, 1] == 1).all()
                assert (data.timing[:, 0, 3] == 0).all()
                assert (data.timing[:, 0, 4] == 2).all()
        elif frequency == "hourly":
            assert data.features[row, data.names.index("origin_session_bar_bucket")] == (
                (local.hour * 60 + local.minute - 570) // 60
            )
        expected = symbols[origin + 1 : origin + 1 + data.valid.shape[1], :3].astype(int)
        expected[:, 1] += 1
        np.testing.assert_array_equal(data.targets[row], expected)
    for previous, following in (
        ("train", "validation"),
        ("validation", "calibration"),
        ("calibration", "test"),
    ):
        assert data.records.iloc[data.splits[previous]]["last_target"].max() < (
            data.records.iloc[data.splits[following]]["timestamp"].min()
        )
    if scope == "monday":
        assert data.valid.shape[1] == 1 and data.valid.all()
        assert not data.records["opening_update"].any()
    elif frequency == "hourly":
        for row in range(len(data.records)):
            valid = data.valid[row]
            assert np.unique(data.timing[row, valid, 5]).size == 1
        assert data.records["opening_update"].any()
    else:
        assert data.valid.shape[1] == 15 and data.valid.all()
    run = tmp_path / "model"
    report = train_paths(
        paths,
        frequency,
        run,
        nn_epochs=2,
        nn_widths=(8,),
        tree_iterations=(3,),
        target_scope=scope,
    )
    backends = {"nn", "boosted", "baseline", "ensemble", "persistence"}
    if scope == "monday":
        backends |= {"prior", "pattern"}
        assert len(report["monday_research"]["folds"]) == 3
    assert set(report["test"]) == backends
    assert report["selected_backend"] in report["validation_scores"]
    if frequency == "hourly":
        slots = report["test"]["nn"]["next_bar_by_slot"]
        assert "bar_1_60m" in slots
        if scope == "all":
            assert "bar_7_30m" in slots
        assert (
            sum(value["samples"] for value in slots.values())
            == report["test"]["nn"]["horizons"]["1"]["samples"]
        )
    recorded = pd.read_csv(run / "test_predictions.csv")
    last = recorded.loc[~recorded["opening_update"]].iloc[-1]
    frame = originals[last["instrument"]]
    csv = tmp_path / "LATEST.csv"
    stamp = pd.to_datetime(last["data_timestamp"], utc=True)
    frame.loc[frame["timestamp"] <= stamp].to_csv(csv, index=False)
    for backend in sorted(backends):
        forecast = predict_path(csv, run, backend)
        assert len(forecast["forecasts"]) == (
            1
            if scope == "monday"
            else 15
            if frequency == "daily"
            else int(recorded.loc[last.name, [f"valid_{h}" for h in range(1, 8)]].sum())
        )
        for item in forecast["forecasts"]:
            h = item["step"]
            assert item["signed_rungs"] == last[f"{backend}_movement_{h}"]
            for head, field in (
                ("movement", "movement_probabilities"),
                ("color", "color_probabilities"),
                ("spread", "spread_probabilities"),
            ):
                for category, probability in enumerate(item[field].values()):
                    assert probability == pytest.approx(
                        last[f"{backend}_{head}_p{category}_{h}"], abs=1e-6
                    )
                assert sum(item[field].values()) == pytest.approx(1)
            assert not {"median_price", "lower_price_10", "upper_price_90"}.intersection(item)
        with_volume = pd.read_csv(csv)
        with_volume["volume"] = -1e30
        with_volume.to_csv(csv, index=False)
        assert predict_path(csv, run, backend) == forecast
    if scope == "monday":
        with pytest.raises(ValueError, match="pre-open"):
            predict_path(csv, run, opening_price=100)
        frame.loc[frame["timestamp"] <= pd.to_datetime(last["target_timestamp"], utc=True)].to_csv(
            csv, index=False
        )
        with pytest.raises(ValueError, match="cannot skip"):
            predict_path(csv, run)
        if frequency == "hourly":
            holiday_origin = pd.Timestamp("2021-09-03 15:30", tz="America/New_York").tz_convert(
                "UTC"
            )
            frame.loc[frame["timestamp"] <= holiday_origin].to_csv(csv, index=False)
            with pytest.raises(ValueError, match="holiday Tuesday"):
                predict_path(csv, run)
            thursday = pd.Timestamp("2021-04-01 15:30", tz="America/New_York").tz_convert("UTC")
            frame.loc[frame["timestamp"] <= thursday].to_csv(csv, index=False)
            assert (
                pd.Timestamp(predict_path(csv, run)["forecasts"][0]["target_timestamp"]).weekday()
                == 0
            )
    elif frequency == "hourly":
        last_open = recorded.loc[recorded["opening_update"]].iloc[-1]
        frame = originals[last_open["instrument"]]
        stamp = pd.to_datetime(last_open["data_timestamp"], utc=True)
        frame.loc[frame["timestamp"] <= stamp].to_csv(csv, index=False)
        update = predict_path(csv, run, opening_price=float(last_open["origin_price"]))
        assert update["opening_price_observed"]
        assert update["forecasts"][0]["opening_bar"]
        assert update["forecasts"][-1]["closing_bar"]
        assert update["forecasts"][-1]["target_bar_minutes"] == 30


@pytest.mark.parametrize("frequency", ["daily", "hourly"])
def test_monday_memory_is_causal_and_skips_closed_mondays(frequency):
    frame = prices(True)
    if frequency == "daily":
        frame["timestamp"] = (
            pd.DatetimeIndex(frame["timestamp"])
            .tz_convert("America/New_York")
            .normalize()
            .tz_localize(None)
            .tz_localize("UTC")
        )
        frame = frame.groupby("timestamp", as_index=False).agg(
            {"open": "first", "high": "max", "low": "min", "close": "last"}
        )
    stamp = (
        pd.Timestamp("2020-09-11 15:30", tz="America/New_York").tz_convert("UTC")
        if frequency == "hourly"
        else pd.Timestamp("2020-09-11", tz="UTC")
    )
    context = MondayContext(frame, frequency)
    original = context.snapshot(stamp)
    assert original is not None and len(original) == len(MONDAY_NAMES)
    assert original[3] == 2  # September 7 was closed; August 31 is the prior Monday.
    changed = frame.copy()
    changed.loc[changed["timestamp"] > stamp, ["open", "high", "low", "close"]] *= 3
    np.testing.assert_array_equal(original, MondayContext(changed, frequency).snapshot(stamp))


def test_monday_patterns_use_only_earlier_training_windows():
    rng = np.random.default_rng(9)
    mondays = pd.date_range("2020-01-06", periods=40, freq="W-MON", tz="UTC").repeat(10)
    count = len(mondays)
    names = ["step_state", "calendar_week_previous_close_zone_bucket", "monday_lag_1_step_state"]
    values = np.column_stack(
        [np.full(count, 3), rng.integers(0, 3, count), rng.choice([0, 6], count)]
    ).astype(np.float32)
    targets = np.zeros((count, 1, 3), dtype=int)
    targets[:, 0, 0] = values[:, 2]
    records = pd.DataFrame(
        {
            "target_timestamp": mondays,
            "timestamp": mondays - pd.Timedelta(days=3),
            "last_target": mondays + pd.Timedelta(hours=20),
        }
    )
    data = PathData(
        values,
        targets,
        np.ones((count, 1), dtype=bool),
        np.zeros((count, 1, 8), dtype=int),
        records,
        {"train": np.arange(300)},
        names,
        {},
    )
    quantizer = FeatureQuantizer.fit(values[:300], names)
    states = quantizer.transform(values)
    fitted, diagnostics = fit_monday_research(data, states)
    assert fitted["feature_names"] == ["monday_lag_1_step_state"]
    assert diagnostics["ranked_patterns"][0]["positive_folds"] == 3
    np.testing.assert_array_equal(
        pattern_predictions(fitted, states)[0][:, 0].argmax(axis=1), targets[:, 0, 0]
    )
    data.features[300:] = 0
    data.targets[300:] = 0
    states[300:] = 0
    assert fit_monday_research(data, states) == (fitted, diagnostics)


def test_direction_first_decoding_preserves_the_discrete_ladder():
    probabilities = np.asarray(
        [[[0.1, 0.1, 0.1, 0.3, 0.15, 0.15, 0.1], [0.1, 0.1, 0.1, 0.4, 0.1, 0.1, 0.1]]]
    )
    np.testing.assert_array_equal(movement_tokens(probabilities), [[3, 3]])
    np.testing.assert_array_equal(movement_tokens(probabilities, True), [[4, 3]])
