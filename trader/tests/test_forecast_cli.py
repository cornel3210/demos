import json
import sys
from pathlib import Path

import pytest

from price_pressure import cli, path_pipeline


def test_cli_routes_monday_training_to_categorical_pipeline(monkeypatch, capsys):
    received = {}

    def train(*args, **kwargs):
        received.update(kwargs)
        return {"selected_backend": "prior", "validation_scores": {"prior": 1}, "test": {}}

    monkeypatch.setattr(path_pipeline, "train_paths", train)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "price-pressure",
            "forecast-train",
            "--csv",
            "prices.csv",
            "--frequency",
            "hourly",
            "--output",
            "model",
            "--target-scope",
            "monday",
        ],
    )
    assert cli.main() == 0
    assert received["target_scope"] == "monday"
    assert json.loads(capsys.readouterr().out)["selected_backend"] == "prior"


@pytest.mark.parametrize("backend", ["best", "nn", "boosted", "prior", "pattern"])
def test_cli_routes_forecast_prediction(monkeypatch, capsys, backend):
    received = []

    def predict(*args):
        received.extend(args)
        return {"task": "monday-symbol", "forecasts": []}

    monkeypatch.setattr(path_pipeline, "predict_path", predict)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "price-pressure",
            "forecast-predict",
            "--csv",
            "prices.csv",
            "--run",
            "model",
            "--model",
            backend,
        ],
    )
    assert cli.main() == 0
    assert received[:3] == [Path("prices.csv"), Path("model"), backend]
    assert json.loads(capsys.readouterr().out)["task"] == "monday-symbol"


def test_cli_routes_weekday_chart_training(monkeypatch, capsys):
    from price_pressure import weekday_pipeline

    received = []

    def train(*args):
        received.extend(args)
        return {
            "weekdays": {
                "Monday": {"selected": "prior", "proper_gate_passed": False, "test": {"prior": {}}}
            }
        }

    monkeypatch.setattr(weekday_pipeline, "train_weekday_charts", train)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "price-pressure",
            "pattern-train",
            "--csv",
            "prices.csv",
            "--frequency",
            "daily",
            "--output",
            "model",
        ],
    )
    assert cli.main() == 0
    assert received[:3] == [[Path("prices.csv")], "daily", Path("model")]
    assert json.loads(capsys.readouterr().out)["weekdays"]["Monday"]["selected"] == "prior"


def test_cli_routes_weekday_chart_prediction(monkeypatch, capsys):
    from price_pressure import weekday_pipeline

    received = []

    def predict(*args):
        received.extend(args)
        return {"task": "weekday-chart-symbol"}

    monkeypatch.setattr(weekday_pipeline, "predict_weekday_chart", predict)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "price-pressure",
            "pattern-predict",
            "--csv",
            "prices.csv",
            "--run",
            "model",
            "--weekday",
            "Friday",
        ],
    )
    assert cli.main() == 0
    assert received == [Path("prices.csv"), Path("model"), 4]
    assert json.loads(capsys.readouterr().out)["task"] == "weekday-chart-symbol"
