import json

import numpy as np
import pandas as pd
import pytest

from price_pressure.chart_features import chart_features, confirmed_pivots, reversal_patterns
from price_pressure.data import read_prices
from price_pressure.weekday_data import origin_features, prepare_weekdays
from price_pressure.weekday_pipeline import predict_weekday_chart, train_weekday_charts


def triangle(descending=False, count=240):
    index = np.arange(count)
    ceiling = 105.0
    floor = 85 + 0.07 * index
    wave = (1 + np.cos(2 * np.pi * index / 10)) / 2
    close = floor + (ceiling - floor) * wave
    if descending:
        close = 220 - close
    return pd.DataFrame(
        {
            "timestamp": pd.bdate_range("2020-01-01", periods=count, tz="UTC"),
            "open": close,
            "high": close + 0.05,
            "low": close - 0.05,
            "close": close,
        }
    )


@pytest.mark.parametrize("descending", [False, True])
def test_triangle_geometry_is_measurable_without_hindsight(descending):
    frame = triangle(descending)
    features, names = chart_features(frame)
    field = "descending_triangle_known" if descending else "ascending_triangle_known"
    assert features[-60:, names.index(f"shape_fast_60_{field}")].max() == 1
    changed = frame.copy()
    changed.loc[200:, ["open", "high", "low", "close"]] *= 3
    np.testing.assert_array_equal(chart_features(changed)[0][:200], features[:200])
    scaled = frame.copy()
    scaled[["open", "high", "low", "close"]] *= 7
    np.testing.assert_allclose(chart_features(scaled)[0], features, atol=1e-4)


def test_pivot_confirmation_waits_and_missing_bars_do_not_create_shapes():
    high = np.asarray([1, 2, 5, 3, 2, 1, 2], dtype=float)
    low = -high
    highs, _ = confirmed_pivots(high, low, np.arange(len(high)), 2)
    assert 4 in highs and 2 not in highs
    frame = triangle()
    positions = np.arange(len(frame))
    positions[190:] += 1
    features, names = chart_features(frame, positions)
    assert features[200, names.index("shape_fast_60_complete_window_known")] == 0
    assert features[200, names.index("shape_fast_60_ascending_triangle_known")] == 0


def test_breakout_uses_frozen_previous_boundary():
    frame = triangle()
    before, names = chart_features(frame)
    changed = frame.copy()
    changed.loc[210, ["open", "high", "low", "close"]] = [106, 107, 105.9, 106.8]
    changed.loc[211, ["open", "high", "low", "close"]] = [106, 106.5, 105, 106]
    changed.loc[212, ["open", "high", "low", "close"]] = [106, 106, 103, 103]
    after, _ = chart_features(changed)
    np.testing.assert_array_equal(before[:210], after[:210])
    assert after[210, names.index("shape_fast_60_breakout_up_known")] == 1
    assert after[211, names.index("shape_fast_60_retest_up_known")] == 1
    assert after[212, names.index("shape_fast_60_failed_up_known")] == 1


@pytest.mark.parametrize("inverse", [False, True])
def test_neckline_confirmation_is_distinct_from_reversal_setup(inverse):
    high = np.asarray([95, 96, 100, 98, 95, 98, 105, 98, 95, 98, 100, 98, 95], dtype=float)
    low = high - 2
    peaks = np.asarray([2, 6, 10])
    empty = np.asarray([], dtype=int)
    if inverse:
        high, low = 220 - low, 220 - high
    args = (
        high,
        low,
        120 if inverse else 95,
        empty if inverse else peaks,
        peaks if inverse else empty,
        0.5,
        2,
    )
    setup = reversal_patterns(*args)
    assert setup[3 if inverse else 2] and setup[-1] == 0
    args = (*args[:2], 130 if inverse else 90, *args[3:])
    assert reversal_patterns(*args)[-1] == (1 if inverse else -1)


@pytest.mark.parametrize("pattern", ["symmetric_triangle", "rising_wedge", "falling_wedge"])
def test_converging_channel_catalogue(pattern):
    frame = triangle(count=300)
    index = np.arange(len(frame))
    wave = (1 + np.cos(2 * np.pi * index / 10)) / 2
    upper, lower = (
        (105 - 0.025 * index, 85 + 0.025 * index)
        if pattern == "symmetric_triangle"
        else (105 + 0.035 * index, 85 + 0.075 * index)
    )
    close = lower + (upper - lower) * wave
    if pattern == "falling_wedge":
        close = 240 - close
    frame["open"] = frame["close"] = close
    frame["high"], frame["low"] = close + 0.05, close - 0.05
    values, names = chart_features(frame)
    columns = [j for j, name in enumerate(names) if name.endswith(pattern + "_known")]
    assert values[-100:, columns].max() == 1


@pytest.mark.parametrize("frequency", ["daily", "hourly"])
def test_chart_data_has_grouped_embargoed_splits_and_causal_origins(tmp_path, frequency):
    from test_paths import prices

    paths = []
    originals = {}
    for instrument in range(3):
        frame = prices(frequency == "hourly", 20 + instrument, "2023-10-27")
        path = tmp_path / f"S{instrument}.csv"
        frame.to_csv(path, index=False)
        paths.append(path)
        originals[path.stem] = frame
    data = prepare_weekdays(paths, frequency)
    assert data.features.shape[1] == len(data.names)
    for phase in ("train", "search", "confirm", "calibration", "test"):
        assert set(data.records.iloc[data.splits[phase]].weekday) == set(range(5))
    for phase, following in (
        ("train", "search"),
        ("search", "confirm"),
        ("confirm", "calibration"),
        ("calibration", "test"),
    ):
        assert (
            data.records.iloc[data.splits[phase]].target_close.max()
            < data.records.iloc[data.splits[following]].forecast_time.min()
        )
    record = data.records.iloc[data.splits["test"][-1]]
    cropped = originals[record.instrument].loc[lambda f: f.timestamp <= record.data_timestamp]
    vector, names, timing, target, _, _, _ = origin_features(cropped, frequency)
    np.testing.assert_allclose(vector, data.features[data.splits["test"][-1]], atol=1e-5)
    assert list(names) == data.names and target == record.target_timestamp
    assert timing[6] == record.weekday
    if frequency == "hourly":
        assert (data.timing[:, 1] == 1).all() and (data.timing[:, 3] == 0).all()


def test_saved_chart_forecast_replays_selected_probabilities(tmp_path, monkeypatch):
    from test_paths import prices

    import price_pressure.weekday_pipeline as pipeline

    paths = []
    for instrument in range(2):
        path = tmp_path / f"S{instrument}.csv"
        prices(False, 30 + instrument).to_csv(path, index=False)
        paths.append(path)
    monkeypatch.setattr(pipeline, "FAMILIES", ("candles", "fast"))
    run = tmp_path / "run"
    report = train_weekday_charts(paths, "daily", run, epochs=1)
    assert len(report["weekdays"]) == 5
    recorded = pd.read_csv(run / "test_predictions.csv")
    last = recorded.iloc[-1]
    raw = read_prices(paths[int(last.instrument[1:])], "daily")
    cropped = tmp_path / "cropped.csv"
    raw.loc[raw.timestamp <= pd.to_datetime(last.data_timestamp, utc=True)].to_csv(
        cropped, index=False
    )
    result = predict_weekday_chart(cropped, run, int(last.weekday))
    assert result["signed_rungs"] == last[f"{result['selected_model']}_movement"]
    for head, field in (
        ("movement", "movement_probabilities"),
        ("color", "color_probabilities"),
        ("spread", "spread_probabilities"),
    ):
        for category, value in enumerate(result[field].values()):
            assert value == pytest.approx(
                last[f"{result['selected_model']}_{head}_p{category}"], abs=1e-6
            )
    assert json.loads((run / "metadata.json").read_text())["chart_format_version"] == 1
    assert not {"price", "predicted_price", "median_price"}.intersection(result)
    with pytest.raises(ValueError, match="no intervening"):
        predict_weekday_chart(cropped, run, (int(last.weekday) + 1) % 5)
