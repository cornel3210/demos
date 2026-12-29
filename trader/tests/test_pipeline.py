import json

import numpy as np
import pandas as pd
import pytest
import torch

from price_pressure.data import (
    check_frequency,
    download_many,
    download_prices,
    make_features,
    validate_prices,
)
from price_pressure.model import PriceTransformer
from price_pressure.pipeline import (
    configure_runtime,
    fit_temperatures,
    make_splits,
    metrics,
    predict,
    prepare_panels,
    probabilities,
    targets,
    train,
)


def prices(length=1200, frequency="B"):
    rng = np.random.default_rng(7)
    close = 100 * np.exp(np.cumsum(rng.normal(0.0002, 0.01, length)))
    return pd.DataFrame(
        {
            "timestamp": pd.date_range("2020-01-01", periods=length, freq=frequency, tz="UTC"),
            "open": close * 0.999,
            "high": close * 1.01,
            "low": close * 0.99,
            "close": close,
        }
    )


def test_splits_purge_all_targets():
    splits = make_splits(1200, 64, [1, 5, 20])
    for left, right in zip(list(splits.values())[:-1], list(splits.values())[1:]):
        assert left[-1] + 20 < right[0]
    assert splits["test"][-1] + 20 < 1200
    with pytest.raises(ValueError, match="Too little data"):
        make_splits(120, 64, [20])
    with pytest.raises(ValueError, match="unique"):
        make_splits(1200, 64, [1, 1])


def test_features_do_not_depend_on_future_prices():
    original = prices()
    changed = original.copy()
    changed.loc[800:, ["open", "high", "low", "close"]] *= 3
    first, _ = make_features(original)
    second, _ = make_features(changed)
    np.testing.assert_array_equal(first[:780], second[:780])
    flat = original.copy()
    flat[["open", "high", "low", "close"]] = 100
    flat_features, _ = make_features(flat)
    assert np.isfinite(flat_features).all()


def test_targets_use_exact_forward_horizons_and_ties_are_not_up():
    close = np.array([10, 11, 9, 11, 12], dtype=float)
    actual = targets(close, [1, 2])
    np.testing.assert_array_equal(actual[:3], [[1, 0], [0, 0], [1, 1]])


def test_validation_rejects_bad_prices_and_frequency():
    valid = validate_prices(prices(100))
    with pytest.raises(ValueError, match="Hourly mode"):
        check_frequency(valid, "hourly")
    broken = valid.copy()
    broken.loc[5, "high"] = 1
    with pytest.raises(ValueError, match="OHLC"):
        validate_prices(broken)
    broken = valid.copy()
    broken.loc[5, "timestamp"] = broken.loc[4, "timestamp"]
    with pytest.raises(ValueError, match="Duplicate"):
        validate_prices(broken)
    broken = valid.copy()
    broken.loc[5, "close"] = np.nan
    with pytest.raises(ValueError, match="finite"):
        validate_prices(broken)


def test_downloader_reports_wholly_empty_provider_rows(tmp_path, monkeypatch):
    import yfinance as yf

    raw = prices(100).set_index("timestamp")
    raw.columns = [column.title() for column in raw.columns]
    raw.iloc[-1] = np.nan
    monkeypatch.setattr(yf, "download", lambda *args, **kwargs: raw)
    output = tmp_path / "daily.csv"
    summary = download_prices("GOOG", "daily", output, None)
    assert summary["rows"] == 99
    assert len(summary["excluded_provider_bars_without_any_prices"]) == 1
    assert output.with_suffix(".metadata.json").exists()
    raw.iloc[-2, 0] = np.nan
    with pytest.raises(ValueError, match="finite"):
        download_prices("GOOG", "daily", tmp_path / "invalid.csv", None)
    assert not (tmp_path / "invalid.csv").exists()


def test_calibration_reduces_overconfidence():
    logits = np.full((100, 1), 8, dtype=np.float32)
    labels = np.array([0, 1] * 50, dtype=np.float32)[:, None]
    temperature = fit_temperatures(logits, labels)
    calibrated = probabilities(logits, temperature)
    assert temperature[0] > 1
    assert (
        metrics(labels, calibrated)["log_loss"]
        < metrics(labels, probabilities(logits, np.ones(1)))["log_loss"]
    )


def test_price_bounds_tolerate_only_machine_precision_rounding():
    frame = validate_prices(prices(100))
    frame.loc[5, "open"] = frame.loc[5, "close"]
    frame.loc[5, "low"] = np.nextafter(frame.loc[5, "close"], np.inf)
    accepted = validate_prices(frame)
    assert accepted.loc[5, "low"] == frame.loc[5, "low"]
    frame.loc[5, "low"] = frame.loc[5, "close"] + 1e-6
    with pytest.raises(ValueError, match="OHLC"):
        validate_prices(frame)


@pytest.mark.parametrize("frequency,bar_frequency", [("daily", "B"), ("hourly", "h")])
def test_train_save_predict_roundtrip(tmp_path, frequency, bar_frequency):
    csv = tmp_path / "prices.csv"
    frame = prices(frequency=bar_frequency)
    frame.to_csv(csv, index=False)
    output = tmp_path / "run"
    report = train(csv, frequency, output, [1, 4], lookback=16, epochs=1, width=32, layers=2)
    metadata = json.loads((output / "metadata.json").read_text(encoding="utf-8"))
    features, _ = make_features(frame)
    splits = make_splits(len(features), 16, [1, 4])
    training_features = features[: splits["train"][-1] + 1]
    np.testing.assert_allclose(metadata["mean"], training_features.mean(axis=0), atol=1e-7)
    np.testing.assert_allclose(
        metadata["std"], np.maximum(training_features.std(axis=0), 1e-6), atol=1e-7
    )
    assert set(report["horizons"]) == {"1", "4"}
    for values in report["horizons"].values():
        assert np.isfinite(values["transformer"]["log_loss"])
        assert sum(item["count"] for item in values["reliability"]) == values["test_origins"]
    assert (output / "test_predictions.csv").exists()
    first = predict(csv, output)
    second = predict(csv, output)
    assert first == second
    assert not first["strictly_after_training_and_evaluation_data"]
    assert all(0 <= item["p_up"] <= 1 for item in first["forecasts"])
    assert all(item["p_up"] + item["p_not_up"] == pytest.approx(1) for item in first["forecasts"])
    with pytest.raises(ValueError, match="not empty"):
        train(csv, frequency, output, [1, 4], lookback=16, epochs=1)
    # Fitting and predicting must not mutate saved weights.
    weights = torch.load(output / "model.pt", weights_only=True)
    assert all(torch.isfinite(value).all() for value in weights.values())


def test_shared_calendar_purges_targets_across_different_stock_histories(tmp_path):
    first = prices()
    second = first.iloc[30:].copy()
    second = second.drop(second.index[::17])
    paths = [tmp_path / "FIRST.csv", tmp_path / "SECOND.csv"]
    first.to_csv(paths[0], index=False)
    second.to_csv(paths[1], index=False)
    panels = prepare_panels(paths, "daily", 16, [1, 20])
    for left, right in zip(
        ["train", "validation", "calibration"], ["validation", "calibration", "test"]
    ):
        latest_target = max(
            panel.aligned["timestamp"].iloc[panel.splits[left][-1] + 20] for panel in panels
        )
        earliest_origin = min(
            panel.aligned["timestamp"].iloc[panel.splits[right][0]] for panel in panels
        )
        assert latest_target < earliest_origin


def test_pooled_training_reports_per_stock_metrics_and_normalizes_training_only(tmp_path):
    paths = [tmp_path / "FIRST.csv", tmp_path / "SECOND.csv"]
    first = prices(800)
    second = first.copy()
    second[["open", "high", "low", "close"]] *= 2
    for path, frame in zip(paths, [first, second]):
        frame.to_csv(path, index=False)
    run = tmp_path / "pooled"
    report = train(paths, "daily", run, [1, 4], lookback=16, epochs=1, width=16, layers=1)
    assert set(report["per_instrument"]) == {"FIRST", "SECOND"}
    panels = prepare_panels(paths, "daily", 16, [1, 4])
    training = np.concatenate([panel.features[: panel.splits["train"][-1] + 1] for panel in panels])
    metadata = json.loads((run / "metadata.json").read_text(encoding="utf-8"))
    np.testing.assert_allclose(metadata["mean"], training.mean(axis=0), atol=1e-7)
    recorded = pd.read_csv(run / "test_predictions.csv")
    assert set(recorded["instrument"]) == {"FIRST", "SECOND"}
    for horizon, result in report["horizons"].items():
        expected = metrics(
            recorded[f"actual_up_{horizon}"].to_numpy(),
            recorded[f"p_up_{horizon}"].to_numpy(),
        )
        assert result["transformer"]["brier"] == pytest.approx(expected["brier"])
        for name, group in recorded.groupby("instrument"):
            expected_stock = metrics(
                group[f"actual_up_{horizon}"].to_numpy(),
                group[f"p_up_{horizon}"].to_numpy(),
            )
            actual = report["per_instrument"][name]["horizons"][horizon]["transformer"]
            assert actual["brier"] == pytest.approx(expected_stock["brier"])
    assert len(predict(paths[0], run)["forecasts"]) == 2


def test_requested_large_architecture_can_optimize_and_reload(tmp_path):
    configure_runtime(42)
    model = PriceTransformer(6, 8, 3)
    optimizer = torch.optim.AdamW(model.parameters(), lr=1e-4)
    x = torch.randn(2, 8, 6)
    y = torch.tensor([[1.0, 0.0, 1.0], [0.0, 1.0, 0.0]])
    before = model.head[-1].weight.detach().clone()
    loss = torch.nn.functional.binary_cross_entropy_with_logits(model(x), y)
    loss.backward()
    assert all(
        torch.isfinite(parameter.grad).all()
        for parameter in model.parameters()
        if parameter.grad is not None
    )
    optimizer.step()
    assert not torch.equal(before, model.head[-1].weight)
    checkpoint = tmp_path / "large.pt"
    torch.save(model.state_dict(), checkpoint)
    restored = PriceTransformer(6, 8, 3)
    restored.load_state_dict(torch.load(checkpoint, weights_only=True))
    model.eval()
    restored.eval()
    with torch.no_grad():
        torch.testing.assert_close(model(x), restored(x))


def test_bulk_download_records_failures_without_claiming_success(tmp_path, monkeypatch):
    from price_pressure import data

    def fake_download(symbol, frequency, output, period):
        if symbol == "BAD":
            raise ValueError("provider unavailable")
        return {"symbol": symbol, "rows": 100}

    monkeypatch.setattr(data, "download_prices", fake_download)
    monkeypatch.setattr(data.time, "sleep", lambda _: None)
    report = download_many(["GOOD", "BAD"], "daily", tmp_path)
    assert [item["symbol"] for item in report["downloads"]] == ["GOOD"]
    assert report["failures"] == [{"symbol": "BAD", "error": "provider unavailable"}]
    persisted = json.loads((tmp_path / "download_manifest.json").read_text(encoding="utf-8"))
    assert persisted == report
