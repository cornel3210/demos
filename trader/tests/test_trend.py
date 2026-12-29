import json

import numpy as np
import pandas as pd
import pytest
import torch

from price_pressure.autoregression import (
    NextStateWindows,
    next_state_loss,
    pretrain_next_states,
)
from price_pressure.burst import BurstConfig, make_burst_features
from price_pressure.indicators import IndicatorConfig, make_indicator_features
from price_pressure.model import PriceTransformer, QuantizedPatchTransformer
from price_pressure.pipeline import Panel, predict, prepare_panels
from price_pressure.quantization import FeatureQuantizer
from price_pressure.scaling import FeatureScaler
from price_pressure.trend import (
    LEGACY_TREND_FEATURE_NAMES,
    PARENT_TREND_FEATURE_NAMES,
    QUANTIZED_TREND_FEATURE_NAMES,
    TREND_FEATURE_NAMES,
    TargetConfig,
    completed_daily_context,
    completed_weekly_context,
    confirmed_structure,
    make_trend_features,
    make_trend_targets,
    oscillation_state,
)
from price_pressure.trend_pipeline import calibrate, softmax, train_trend, trend_loss


def trend_prices(hourly=False):
    if hourly:
        days = pd.bdate_range("2020-01-01", periods=400, tz="America/New_York")
        timestamps = pd.DatetimeIndex(
            [day + pd.Timedelta(hours=9.5 + hour) for day in days for hour in range(7)]
        ).tz_convert("UTC")
    else:
        timestamps = pd.bdate_range("2020-01-01", periods=900, tz="UTC")
    rng = np.random.default_rng(17)
    close = 100 * np.exp(np.cumsum(rng.normal(0.0002, 0.008, len(timestamps))))
    return pd.DataFrame(
        {
            "timestamp": timestamps,
            "open": close * 0.999,
            "high": close * 1.005,
            "low": close * 0.995,
            "close": close,
        }
    )


@pytest.mark.parametrize("hourly", [False, True])
def test_trend_features_are_causal_and_price_scale_invariant(hourly):
    frame = trend_prices(hourly)
    frequency = "hourly" if hourly else "daily"
    original, aligned = make_trend_features(frame, frequency)
    changed = frame.copy()
    cutoff = 330 * 7 + 3 if hourly else 700
    changed.loc[cutoff:, ["open", "high", "low", "close"]] *= 1.3
    altered, altered_frame = make_trend_features(changed, frequency)
    mask = aligned["timestamp"] < frame["timestamp"].iloc[cutoff]
    assert aligned["timestamp"].equals(altered_frame["timestamp"])
    np.testing.assert_array_equal(original[mask], altered[mask])
    scaled = frame.copy()
    scaled[["open", "high", "low", "close"]] *= 2
    scaled_features, _ = make_trend_features(scaled, frequency)
    np.testing.assert_allclose(original, scaled_features, atol=1e-5)
    assert np.isfinite(original).all()


def test_hourly_context_never_uses_same_session_aggregate():
    frame = trend_prices(hourly=True).iloc[:21]
    daily, lookup = completed_daily_context(frame)
    np.testing.assert_array_equal(lookup[:7], np.full(7, -1))
    np.testing.assert_array_equal(lookup[7:14], np.zeros(7))
    assert daily["close"].iloc[0] == frame["close"].iloc[6]


def test_daily_context_never_uses_same_week_aggregate():
    frame = trend_prices().iloc[:13]
    weekly, lookup = completed_weekly_context(frame)
    np.testing.assert_array_equal(lookup[:3], np.full(3, -1))
    np.testing.assert_array_equal(lookup[3:8], np.zeros(5))
    assert weekly["close"].iloc[0] == frame["close"].iloc[2]


@pytest.mark.parametrize("hourly", [False, True])
def test_parent_direction_and_speed_use_completed_higher_timeframe(hourly):
    frame = trend_prices(hourly)
    frequency = "hourly" if hourly else "daily"
    features, aligned = make_trend_features(frame, frequency)
    parent, _ = completed_daily_context(frame) if hourly else completed_weekly_context(frame)
    ma = parent["close"].ewm(span=2, min_periods=2, adjust=False).mean()
    expected_ma = ma.iloc[-2]
    change = ma.iloc[-2] - ma.iloc[-3]
    atr = aligned["atr"].iloc[-1]
    assert aligned["parent_ma"].iloc[-1] == pytest.approx(expected_ma)
    assert features[-1, TREND_FEATURE_NAMES.index("parent_trend_direction")] == np.sign(change)
    assert features[-1, TREND_FEATURE_NAMES.index("parent_trend_speed_atr")] == pytest.approx(
        abs(change) / atr, rel=1e-5
    )
    assert features[-1, TREND_FEATURE_NAMES.index("parent_ma_deviation_atr")] == pytest.approx(
        (aligned["close"].iloc[-1] - expected_ma) / atr, rel=1e-5
    )
    month_parent, _ = completed_daily_context(frame) if hourly else (frame, None)
    monthly_ma = month_parent["close"].ewm(span=21, min_periods=21, adjust=False).mean()
    endpoint = -2 if hourly else -1
    monthly_change = monthly_ma.iloc[endpoint] - monthly_ma.iloc[endpoint - 1]
    assert features[-1, TREND_FEATURE_NAMES.index("month_ma_trend_direction")] == np.sign(
        monthly_change
    )
    assert features[-1, TREND_FEATURE_NAMES.index("month_ma_speed_atr")] == pytest.approx(
        abs(monthly_change) / atr, rel=1e-5
    )


def test_swing_confirmation_and_higher_high_higher_low_are_delayed():
    frame = pd.DataFrame(
        {"high": [3, 4, 7, 5, 4, 5, 8, 6, 5, 6, 5], "low": [3, 2, 1, 2, 3, 4, 3, 2, 3, 4, 3]}
    )
    structure = confirmed_structure(frame, 2)
    assert structure["resistance"].iloc[:4].isna().all()
    assert structure["resistance"].iloc[4] == 7
    assert structure["resistance"].iloc[7] == 7
    assert structure["resistance"].iloc[8] == 8
    assert structure["structure_direction"].iloc[8] == 0
    assert structure["structure_direction"].iloc[9] == 1
    assert structure["hh"].iloc[9] == structure["hl"].iloc[9] == 1


def test_oscillation_features_distinguish_faster_cycles():
    frame = trend_prices()
    crossing_rates = []
    for period in [8, 32]:
        cycle = frame.copy()
        close = 100 + 2 * np.sin(np.arange(len(frame)) * 2 * np.pi / period)
        cycle["open"] = cycle["close"] = close
        cycle["high"], cycle["low"] = close + 0.2, close - 0.2
        features, _ = make_trend_features(cycle, "daily")
        crossing_rates.append(
            features[:, TREND_FEATURE_NAMES.index("local_crossing_rate_20")].mean()
        )
    assert crossing_rates[0] > crossing_rates[1] * 2


def test_phase_proxy_encodes_residual_position_without_future_data():
    delta = pd.Series(2 * np.cos(np.arange(120) * 2 * np.pi / 10 + 0.2))
    atr = pd.Series(np.ones(120))
    state = oscillation_state(delta, atr)
    known = state["phase_known"] > 0
    assert known.sum() > 50
    np.testing.assert_allclose(
        state.loc[known, "phase_sin"] ** 2 + state.loc[known, "phase_cos"] ** 2, 1
    )
    assert (np.sign(state.loc[known, "phase_cos"]) == np.sign(delta[known])).all()
    changed = delta.copy()
    changed.iloc[80:] *= 10
    pd.testing.assert_frame_equal(state.iloc[:80], oscillation_state(changed, atr).iloc[:80])
    flat = oscillation_state(pd.Series(np.zeros(120)), atr)
    assert not flat["phase_known"].any()


def test_robust_scaling_preserves_bounded_features_and_clips_continuous_outliers():
    names = ["price_velocity_atr", "parent_trend_direction", "parent_phase_sin"]
    training = np.array([[0, -1, -0.5], [1, 0, 0], [2, 1, 0.5], [3, 1, 1]], dtype=float)
    scaler = FeatureScaler.fit(training, names, clip=4)
    assert scaler.center[0] == 1.5
    np.testing.assert_array_equal(scaler.center[1:], [0, 0])
    np.testing.assert_array_equal(scaler.scale[1:], [1, 1])
    unseen = np.array([[100000, -1, -0.75]], dtype=float)
    np.testing.assert_array_equal(scaler.transform(unseen), [[4, -1, -0.75]])
    restored = FeatureScaler.restore(scaler.metadata())
    np.testing.assert_array_equal(restored.transform(unseen), scaler.transform(unseen))
    constant = FeatureScaler.fit(np.ones((5, 1)), ["continuous"])
    assert np.isfinite(constant.transform(np.array([[2.0]]))).all()


@pytest.mark.parametrize("direction", [1, -1])
def test_burst_pullback_sizes_durations_and_recovery_are_observed_and_causal(direction):
    prefix = 100 + np.arange(40) * 0.01
    close = np.r_[prefix, prefix[-1] + np.array([5, 6, 4, 3, 4.5])]
    frame = pd.DataFrame({"close": 100 + direction * (close - 100)})
    atr = pd.Series(np.ones(len(frame)))
    config = BurstConfig()
    features = make_burst_features(frame, atr, config)
    last = features.iloc[-1]
    assert last["burst_direction"] == direction
    assert last["burst_leg_size_atr"] == pytest.approx(6)
    assert last["burst_leg_duration_fraction"] * config.burst_window == 2
    assert last["pullback_size_atr"] == pytest.approx(1.5)
    assert last["pullback_max_depth_atr"] == pytest.approx(3)
    assert last["pullback_duration_fraction"] * config.burst_window == 3
    assert last["pullback_retracement_ratio"] == pytest.approx(0.25)
    assert last["pullback_duration_ratio"] == pytest.approx(1.5)
    assert last["pullback_speed_ratio"] == pytest.approx(1 / 6)
    assert last["pullback_recovery_fraction"] == pytest.approx(0.5)
    assert last["burst_progress_velocity_atr"] == pytest.approx(1.5)
    changed = frame.copy()
    changed.loc[43:, "close"] += 20
    pd.testing.assert_frame_equal(
        features.iloc[:43], make_burst_features(changed, atr, config).iloc[:43]
    )
    scaled = frame * 10
    np.testing.assert_allclose(
        features, make_burst_features(scaled, atr * 10, config), equal_nan=True, atol=1e-9
    )
    expired = pd.concat(
        [frame, pd.DataFrame({"close": [frame["close"].iloc[-1]] * 30})], ignore_index=True
    )
    extended = make_burst_features(expired, pd.Series(np.ones(len(expired))), config)
    assert extended["burst_context_known"].iloc[-1] == 0
    disabled = make_burst_features(frame, atr, BurstConfig(burst_atr=100))
    assert not disabled["burst_context_known"].any()


@pytest.mark.parametrize("hourly", [False, True])
def test_volume_is_completely_excluded_from_model_inputs(hourly):
    frame = trend_prices(hourly)
    frequency = "hourly" if hourly else "daily"
    original, _ = make_trend_features(frame, frequency)
    frame["volume"] = np.where(np.arange(len(frame)) % 2, np.nan, -1e20)
    altered, _ = make_trend_features(frame, frequency)
    np.testing.assert_array_equal(original, altered)
    assert not any("volume" in name for name in TREND_FEATURE_NAMES)
    scaler = FeatureScaler.fit(original[: len(original) // 2], TREND_FEATURE_NAMES)
    for name in ("burst_direction", "burst_context_known", "pullback_recovery_fraction"):
        assert scaler.bounded[TREND_FEATURE_NAMES.index(name)]
    assert not scaler.bounded[TREND_FEATURE_NAMES.index("pullback_retracement_ratio")]


@pytest.mark.parametrize(
    "options",
    [{"burst_window": 1}, {"speed_window": 0}, {"burst_atr": 0}, {"burst_speed_ratio": np.nan}],
)
def test_invalid_burst_configuration_is_rejected(options):
    with pytest.raises(ValueError):
        BurstConfig(**options).validate()


@pytest.mark.parametrize("version", [2, 3])
def test_old_trend_artifacts_keep_original_inputs_and_regression_units(tmp_path, version):
    frame = trend_prices()
    csv = tmp_path / "STOCK.csv"
    frame.to_csv(csv, index=False)
    names = PARENT_TREND_FEATURE_NAMES if version == 3 else LEGACY_TREND_FEATURE_NAMES
    features, aligned = make_trend_features(
        frame, "daily", include_parent_context=version == 3, include_burst_context=False
    )
    model_config = {
        "feature_count": len(names),
        "lookback": 16,
        "horizon_count": 10,
        "width": 16,
        "layers": 1,
        "dropout": 0.0,
    }
    torch.manual_seed(23)
    model = PriceTransformer(**model_config).eval()
    metadata = {
        "format_version": version,
        "task": "trend",
        "frequency": "daily",
        "horizons": [1, 4],
        "feature_names": names,
        "model_config": model_config,
        "seed": 42,
        "target_config": {"reference_scale": "month", "move_atr": 1, "break_buffer_atr": 0.5},
        "move_temperatures": [1, 1],
        "break_temperatures": [1, 1],
        "calibration_status": [{"break_calibration": "uncalibrated: test fixture"}] * 2,
        "confidence_threshold": 0.6,
        "training_data_last_timestamp": str(aligned["timestamp"].iloc[-1]),
    }
    if version == 3:
        scaler = FeatureScaler.fit(features[:300], names)
        normalized = scaler.transform(features[-16:])
        metadata["feature_scaler"] = scaler.metadata()
        metadata["target_scaler"] = {"center": [1.0, -2.0], "scale": [2.0, 3.0]}
    else:
        mean, std = features[:300].mean(axis=0), features[:300].std(axis=0).clip(min=1e-6)
        metadata["mean"], metadata["std"] = mean.tolist(), std.tolist()
        normalized = (features[-16:] - mean) / std
    with torch.no_grad():
        expected = (
            model(torch.tensor(normalized[None], dtype=torch.float32)).numpy().reshape(1, 2, 5)
        )
    run = tmp_path / "legacy"
    run.mkdir()
    torch.save(model.state_dict(), run / "model.pt")
    (run / "metadata.json").write_text(json.dumps(metadata), encoding="utf-8")
    forecast = predict(csv, run)
    assert "burst_context" not in forecast
    assert ("parent_context" in forecast) == (version == 3)
    for h, item in enumerate(forecast["forecasts"]):
        deviation = expected[0, h, 0]
        if version == 3:
            deviation = (
                deviation * metadata["target_scaler"]["scale"][h]
                + metadata["target_scaler"]["center"][h]
            )
        assert item["predicted_future_ma_deviation_atr"] == pytest.approx(deviation, abs=1e-6)
        probability = softmax(expected[..., 1:4], np.ones(2))[0, h]
        np.testing.assert_allclose(
            list(item["first_move_probabilities"].values()), probability, atol=1e-7
        )


def target_frame():
    return pd.DataFrame(
        {
            "open": [100, 100, 105, 98],
            "high": [101, 106, 106, 99],
            "low": [99, 100, 97, 97],
            "close": [100, 105, 98, 98],
            "atr": [2, 2, 2, 2],
            "month_ma": [100, 100.5, 101, 101],
            "month_ma_slope": [0.2] * 4,
            "month_direction": [1.0] * 4,
            "month_support": [99.0] * 4,
            "month_resistance": [110.0] * 4,
        }
    )


def test_first_up_move_survives_later_reversal_and_break_uses_frozen_level():
    frame = target_frame()
    outcome = make_trend_targets(frame, [1, 2], TargetConfig())
    assert outcome[0, 0, 1] == outcome[0, 1, 1] == 2
    assert outcome[0, 0, 3] == 0
    assert outcome[0, 1, 3] == 1
    assert outcome[0, 1, 0] == pytest.approx(-1.5)
    frame.loc[1:, "atr"] = 100
    np.testing.assert_array_equal(outcome[0], make_trend_targets(frame, [1, 2], TargetConfig())[0])


@pytest.mark.parametrize("opened,move,valid", [(100, 1, 0), (103, 2, 1), (97, 0, 1)])
def test_first_hit_ambiguity_and_opening_gaps(opened, move, valid):
    frame = target_frame()
    frame.loc[1, ["open", "high", "low", "close"]] = [opened, 106, 96, 100]
    outcome = make_trend_targets(frame, [1, 2], TargetConfig())
    assert outcome[0, 0, 1] == move
    assert outcome[0, 0, 2] == outcome[0, 1, 2] == valid


def test_none_move_and_inactive_trend_have_explicit_masks():
    frame = target_frame()
    frame.loc[:, ["open", "close"]] = 100
    frame.loc[:, "high"], frame.loc[:, "low"] = 101, 99
    frame.loc[:, "month_direction"] = frame.loc[:, "month_ma_slope"] = 0
    outcome = make_trend_targets(frame, [1, 2], TargetConfig())
    assert outcome[0, 1, 1] == 1
    assert outcome[0, 1, 2] == 1
    assert outcome[0, 1, 4] == 0


def test_invalid_move_and_break_labels_do_not_contribute_gradients():
    prediction = torch.randn(2, 5, requires_grad=True)
    target = torch.zeros(2, 1, 5)
    target[..., 1] = 1
    loss = trend_loss(prediction, target)
    loss.backward()
    assert torch.equal(prediction.grad[:, 1:], torch.zeros(2, 4))
    assert prediction.grad[:, 0].abs().sum() > 0


def test_multiclass_calibration_and_insufficient_break_variation_are_explicit():
    labels = np.zeros((90, 1, 5), dtype=np.float32)
    labels[:, 0, 1] = np.arange(90) % 3
    labels[:, 0, 2] = labels[:, 0, 4] = 1
    logits = np.zeros((90, 1, 5), dtype=np.float32)
    logits[:, 0, 3] = 8
    move_t, _, status = calibrate(logits, labels)
    assert move_t[0] > 1
    assert status[0]["break_calibration"].startswith("uncalibrated")
    probability = softmax(logits[..., 1:4], move_t)
    np.testing.assert_allclose(probability.sum(axis=-1), 1)


def test_training_refuses_to_invent_break_probabilities_without_active_trends(tmp_path):
    frame = trend_prices()
    frame["open"] = frame["close"] = 100.0
    frame["high"], frame["low"] = 100.1, 99.9
    csv = tmp_path / "flat.csv"
    frame.to_csv(csv, index=False)
    with pytest.raises(ValueError, match="Too few active training trends"):
        train_trend(csv, "daily", tmp_path / "run", [1, 4], epochs=1, width=16, layers=1)
    assert not (tmp_path / "run").exists()


@pytest.mark.parametrize("frequency", ["daily", "hourly"])
def test_trend_training_and_versioned_prediction_roundtrip(tmp_path, frequency):
    csv = tmp_path / "STOCK.csv"
    trend_prices(hourly=frequency == "hourly").to_csv(csv, index=False)
    run = tmp_path / "run"
    burst_config = BurstConfig(
        speed_window=12, burst_window=8, burst_atr=0.75, burst_speed_ratio=1.5
    )
    report = train_trend(
        csv,
        frequency,
        run,
        [1, 4],
        lookback=16,
        epochs=1,
        width=16,
        layers=1,
        burst_config=burst_config,
    )
    assert report["task"] == "trend"
    metadata = json.loads((run / "metadata.json").read_text(encoding="utf-8"))
    assert metadata["format_version"] == 4
    panels = prepare_panels(
        [csv],
        frequency,
        16,
        [1, 4],
        feature_builder=lambda frame: make_trend_features(
            frame, frequency, burst_config=burst_config
        ),
        target_builder=lambda frame: make_trend_targets(frame, [1, 4], TargetConfig()),
    )
    panel = panels[0]
    scaler = FeatureScaler.restore(metadata["feature_scaler"])
    training_features = panel.features[: panel.splits["train"][-1] + 1]
    np.testing.assert_allclose(
        scaler.center[~scaler.bounded], np.median(training_features, axis=0)[~scaler.bounded]
    )
    np.testing.assert_allclose(
        metadata["target_scaler"]["center"],
        np.median(panel.labels[panel.splits["train"], :, 0], axis=0),
    )
    forecast = predict(csv, run)
    assert "burst_context" in forecast
    model = PriceTransformer(**metadata["model_config"])
    model.load_state_dict(torch.load(run / "model.pt", weights_only=True))
    model.eval()
    with torch.no_grad():
        expected_logits = (
            model(torch.tensor(scaler.transform(panel.features[-16:])[None]))
            .numpy()
            .reshape(1, 2, 5)
        )
    expected_move = softmax(expected_logits[..., 1:4], np.array(metadata["move_temperatures"]))
    for h, item in enumerate(forecast["forecasts"]):
        np.testing.assert_allclose(
            list(item["first_move_probabilities"].values()), expected_move[0, h], atol=1e-7
        )
    with_volume = pd.read_csv(csv)
    with_volume["volume"] = -1e20
    with_volume.to_csv(csv, index=False)
    assert forecast == predict(csv, run)
    assert forecast["parent_context"]["timeframe"] == (
        "daily" if frequency == "hourly" else "weekly"
    )
    assert forecast == predict(csv, run)
    for item in forecast["forecasts"]:
        assert sum(item["first_move_probabilities"].values()) == pytest.approx(1)
        assert np.isfinite(item["predicted_future_ma_deviation_atr"])
        assert item["p_trend_break"] is None or 0 <= item["p_trend_break"] <= 1
    saved = pd.read_csv(run / "test_predictions.csv")
    for horizon, result in report["horizons"].items():
        valid = saved[f"move_valid_{horizon}"].to_numpy() > 0
        probabilities = saved[[f"p_{name}_{horizon}" for name in ("down", "none", "up")]].to_numpy()
        actual = saved[f"actual_move_{horizon}"].to_numpy()
        expected = (probabilities[valid].argmax(axis=1) == actual[valid]).mean()
        assert result["move"]["accuracy"] == pytest.approx(expected)
        expected_mae = np.abs(
            saved[f"predicted_deviation_{horizon}"] - saved[f"actual_deviation_{horizon}"]
        ).mean()
        assert result["deviation"]["model"]["mae_atr"] == pytest.approx(expected_mae)


def test_rsi_uses_wilder_seed_and_macd_preserves_signal_and_crossing():
    close = [
        44.34,
        44.09,
        44.15,
        43.61,
        44.33,
        44.83,
        45.10,
        45.42,
        45.84,
        46.08,
        45.89,
        46.03,
        45.61,
        46.28,
        46.28,
        46.00,
    ]
    frame = pd.DataFrame({"close": close})
    indicators = make_indicator_features(frame, pd.Series(np.ones(len(frame))), IndicatorConfig())
    assert indicators["rsi"].iloc[:14].isna().all()
    assert indicators["rsi"].iloc[14] == pytest.approx(0.7046413502)
    assert indicators["rsi"].iloc[15] == pytest.approx(0.6624961855)
    frame = pd.DataFrame({"close": [100, 101, 104, 102, 103, 105]})
    config = IndicatorConfig(rsi_period=2, macd_fast=2, macd_slow=3, macd_signal=2)
    indicators = make_indicator_features(frame, pd.Series(np.full(6, 2.0)), config)
    assert indicators["macd_atr"].iloc[3] == pytest.approx(0.0856481481)
    assert indicators["macd_signal_atr"].iloc[3] == pytest.approx(0.1635802469)
    assert indicators["macd_histogram_atr"].iloc[3] == pytest.approx(-0.0779320988)
    assert indicators["macd_cross_direction"].iloc[5] == 1


@pytest.mark.parametrize("hourly", [False, True])
def test_indicator_feature_schema_is_causal_and_price_scale_invariant(hourly):
    frame = trend_prices(hourly)
    frequency = "hourly" if hourly else "daily"
    original, aligned = make_trend_features(frame, frequency, include_indicators=True)
    changed = frame.copy()
    cutoff = 2300 if hourly else 700
    changed.loc[cutoff:, ["open", "high", "low", "close"]] *= 1.3
    altered, _ = make_trend_features(changed, frequency, include_indicators=True)
    before = aligned["timestamp"] < frame["timestamp"].iloc[cutoff]
    np.testing.assert_array_equal(original[before], altered[before])
    frame[["open", "high", "low", "close"]] *= 7
    scaled, _ = make_trend_features(frame, frequency, include_indicators=True)
    np.testing.assert_allclose(original, scaled, atol=1e-5)
    assert original.shape[1] == len(QUANTIZED_TREND_FEATURE_NAMES)


def test_quantizer_preserves_categories_masks_unknowns_and_restores_training_bins():
    names = ["measurement", "trend_direction", "cycle_phase_sin", "cycle_phase_known"]
    training = np.column_stack(
        [
            np.arange(12),
            np.tile([-1, 0, 1], 4),
            np.r_[np.full(6, 1e9), np.linspace(-1, 1, 6)],
            np.r_[np.zeros(6), np.ones(6)],
        ]
    )
    quantizer = FeatureQuantizer.fit(training, names)
    states = quantizer.transform(training)
    np.testing.assert_array_equal(states[:, 1], training[:, 1] + 1)
    np.testing.assert_array_equal(states[:, 3], training[:, 3])
    assert (states[:6, 2] == 0).all()
    assert (states[6:, 2] > 0).all()
    changed = training.copy()
    changed[:6, 2] = -1e9
    np.testing.assert_array_equal(quantizer.edges[2], FeatureQuantizer.fit(changed, names).edges[2])
    future = training[:2].copy()
    future[:, 0] = [-100, 100]
    np.testing.assert_array_equal(quantizer.transform(future)[:, 0], [1, 6])
    restored = FeatureQuantizer.restore(quantizer.metadata())
    np.testing.assert_array_equal(restored.transform(future), quantizer.transform(future))
    invalid = quantizer.metadata()
    invalid["edges"][0].reverse()
    with pytest.raises(ValueError, match="ordering"):
        FeatureQuantizer.restore(invalid)
    constant = FeatureQuantizer.fit(np.ones((12, 1)), ["measurement"])
    assert constant.occupied_training_states == [1]
    noise = np.array([[-1e-14], [0.0], [1e-14]])
    stable = FeatureQuantizer.fit(noise, ["close_location"])
    assert stable.occupied_training_states == [1]
    np.testing.assert_array_equal(stable.transform(noise), np.full((3, 1), 6))


def test_overlapping_patch_tokens_keep_order_and_include_the_last_bar():
    model = QuantizedPatchTransformer(1, 149, 5, width=4, layers=1, category_dim=1)
    with torch.no_grad():
        model.category_embeddings.weight.zero_()
        model.category_embeddings.weight[1] = 1
        model.bar_projection.weight.fill_(1)
        model.bar_projection.bias.zero_()
        model.patch_projection.weight.copy_(torch.arange(1, 6).reshape(1, 1, 5).expand(4, 4, 5))
        model.patch_projection.bias.zero_()
    states = torch.zeros(1, 149, 1, dtype=torch.long)
    states[0, 4, 0] = 1
    tokens = model.tokenize(states)
    assert tokens.shape == (1, 73, 4)
    np.testing.assert_array_equal(tokens[0, :3, 0].detach(), [20, 12, 4])
    assert not tokens[0, 3:].any()
    states.zero_()
    states[0, -1, 0] = 1
    tokens = model.tokenize(states)
    assert not tokens[0, :-1].any()
    assert tokens[0, -1, 0] == 20
    with pytest.raises(ValueError, match="integer"):
        model.tokenize(states.float())
    with pytest.raises(ValueError, match="final token"):
        QuantizedPatchTransformer(1, 150, 5)


@pytest.mark.parametrize("frequency", ["daily", "hourly"])
@pytest.mark.parametrize("pretrain_epochs", [0, 1])
def test_quantized_training_and_prediction_use_saved_indicators_bins_and_patch_config(
    tmp_path, frequency, pretrain_epochs
):
    frame = trend_prices(frequency == "hourly")
    csv = tmp_path / "STOCK.csv"
    frame.to_csv(csv, index=False)
    run = tmp_path / "quantized"
    indicator_config = IndicatorConfig(rsi_period=5, macd_fast=3, macd_slow=7, macd_signal=3)
    train_trend(
        csv,
        frequency,
        run,
        [1, 4],
        lookback=15,
        epochs=1,
        width=16,
        layers=1,
        model_type="quantized-patch",
        bins=5,
        category_dim=3,
        indicator_config=indicator_config,
        pretrain_epochs=pretrain_epochs,
        pretrain_learning_rate=0.0002,
        pretrain_patience=2,
    )
    metadata = json.loads((run / "metadata.json").read_text(encoding="utf-8"))
    assert metadata["format_version"] == (6 if pretrain_epochs else 5)
    if pretrain_epochs:
        assert metadata["pretraining"]["epochs_run"] == 1
        assert metadata["pretraining"]["learning_rate"] == 0.0002
        assert (run / "pretraining_checkpoint.pt").exists()
        assert set(metadata["pretraining"]["validation"]["groups"]) == {
            "all_features",
            "price_candles",
            "indicators",
        }
    features, _ = make_trend_features(
        frame, frequency, include_indicators=True, indicator_config=indicator_config
    )
    scaler = FeatureScaler.restore(metadata["feature_scaler"])
    quantizer = FeatureQuantizer.restore(metadata["quantizer"])
    states = quantizer.transform(scaler.transform(features[-15:]))
    model = QuantizedPatchTransformer(**metadata["model_config"])
    model.load_state_dict(torch.load(run / "model.pt", weights_only=True))
    model.eval()
    with torch.no_grad():
        expected = model(torch.tensor(states[None])).numpy().reshape(1, 2, 5)
    expected_move = softmax(expected[..., 1:4], np.array(metadata["move_temperatures"]))
    forecast = predict(csv, run)
    assert forecast["representation"]["tokens"] == 6
    assert forecast["indicator_context"]["rsi_period"] == 5
    for h, item in enumerate(forecast["forecasts"]):
        np.testing.assert_allclose(
            list(item["first_move_probabilities"].values()), expected_move[0, h], atol=1e-7
        )
    frame["volume"] = -1e20
    frame.to_csv(csv, index=False)
    assert forecast == predict(csv, run)


def test_autoregressive_logits_cannot_see_later_bars():
    model = QuantizedPatchTransformer(
        2,
        149,
        5,
        width=8,
        layers=2,
        dropout=0,
        autoregressive=True,
        feature_kinds=["continuous", "binary"],
    ).eval()
    states = torch.ones(2, 149, 2, dtype=torch.long)
    changed = states.clone()
    changed[:, 100:, 0] = 6
    changed[:, 100:, 1] = 0
    with torch.no_grad():
        original = model.pretraining_logits(states)
        altered = model.pretraining_logits(changed)
    # Token 47 ends at bar 98; token 48 is the first to observe bar 100.
    torch.testing.assert_close(original[:, :48], altered[:, :48], rtol=0, atol=0)
    assert not torch.equal(original[:, 48:], altered[:, 48:])
    assert original.shape == (2, 73, 2, 2, 7)
    assert (original.argmax(dim=-1)[..., 1] <= 1).all()
    assert (original.argmax(dim=-1)[..., 0] >= 1).all()


def test_next_state_words_target_only_new_suffixes_and_mask_prior_partition_labels():
    states = np.repeat(np.arange(160)[:, None], 2, axis=1)
    dataset = NextStateWindows(states, np.array([148]), 149, 5, 2, 140, 150)
    x, targets, rows = dataset[0]
    np.testing.assert_array_equal(x[:, 0], np.arange(149))
    np.testing.assert_array_equal(targets[:, :, 0], np.arange(5, 151).reshape(73, 2))
    np.testing.assert_array_equal(rows, (np.arange(5, 151) >= 140).reshape(73, 2))
    assert targets[-1, :, 0].tolist() == [149, 150]
    train = NextStateWindows(states, np.array([148]), 149, 5, 2, 0, 150)
    assert train[0][2].all()


def test_next_state_loss_excludes_unavailable_targets_and_invalid_categories():
    model = QuantizedPatchTransformer(
        3,
        9,
        5,
        width=4,
        layers=1,
        autoregressive=True,
        feature_kinds=["continuous", "binary", "direction"],
    )
    raw = torch.randn(1, 3, 2, 3, 7, requires_grad=True)
    logits = raw.masked_fill(~model.valid_states[None, None, None], -1e9)
    targets = torch.ones(1, 3, 2, 3, dtype=torch.long)
    targets[0, 1, 0, 0] = 0
    rows = torch.ones(1, 3, 2, dtype=torch.bool)
    rows[:, 0] = False
    loss, valid = next_state_loss(logits, targets, rows, model)
    assert torch.isfinite(loss)
    assert not valid[0, 1, 0, 0]
    loss.backward()
    assert not raw.grad[:, 0].any()
    assert not raw.grad[0, 1, 0, 0].any()
    assert not raw.grad[..., 1, 2:].any()
    assert not raw.grad[..., 2, 3:].any()
    assert not raw.grad[..., 0, 0].any()
    assert raw.grad.abs().sum() > 0
    targets[0, 1, 1, 1] = 6
    with pytest.raises(ValueError, match="vocabulary"):
        next_state_loss(logits, targets, rows, model)


def test_pretraining_restores_best_encoder_without_training_forecast_heads(tmp_path):
    model = QuantizedPatchTransformer(
        2,
        9,
        5,
        width=8,
        layers=1,
        dropout=0,
        autoregressive=True,
        feature_kinds=["continuous", "binary"],
    )
    initial_encoder = model.encoder.layers[0].linear1.weight.detach().clone()
    initial_forecast_head = model.head[1].weight.detach().clone()
    states = np.column_stack([np.arange(30) % 6 + 1, np.arange(30) % 2])
    panel = Panel(
        "STOCK",
        states,
        pd.DataFrame(),
        np.zeros((30, 1)),
        {"train": np.arange(8, 18), "validation": np.arange(20, 26)},
    )
    result = pretrain_next_states(
        model,
        [panel],
        [states],
        ["return", "context_known"],
        tmp_path,
        epochs=2,
        batch_size=4,
        learning_rate=0.001,
    )
    assert not torch.equal(initial_encoder, model.encoder.layers[0].linear1.weight)
    torch.testing.assert_close(initial_forecast_head, model.head[1].weight, rtol=0, atol=0)
    checkpoint = torch.load(tmp_path / "pretraining_checkpoint.pt", weights_only=True)
    for name, value in model.state_dict().items():
        torch.testing.assert_close(value, checkpoint[name], rtol=0, atol=0)
    assert result["validation"]["groups"]["price_candles"]["state_labels"] > 0
