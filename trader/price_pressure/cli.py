import argparse
import json
import sys
from pathlib import Path

from .burst import BurstConfig
from .data import download_many, download_prices
from .indicators import IndicatorConfig
from .pipeline import predict, train
from .trend import SCALES, TargetConfig
from .trend_pipeline import train_trend
from .weekday_data import WEEKDAYS


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Price-only transformer forecasts. Does not identify hidden trading intentions."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    download = commands.add_parser("download", help="Download completed adjusted OHLC bars")
    download.add_argument("--symbol", default="GOOG")
    download.add_argument("--frequency", choices=["daily", "hourly"], required=True)
    download.add_argument("--period", help="Provider period; defaults to 10y daily / 730d hourly")
    download.add_argument("--output", type=Path, required=True)

    training = commands.add_parser("train", help="Train, calibrate, and evaluate chronologically")
    inputs = training.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--csv", type=Path, nargs="+")
    inputs.add_argument("--data-dir", type=Path, help="Train jointly on all CSVs in this directory")
    training.add_argument("--frequency", choices=["daily", "hourly"], required=True)
    training.add_argument("--output", type=Path, required=True)
    training.add_argument("--horizons", type=int, nargs="+")
    training.add_argument("--lookback", type=int, default=149)
    training.add_argument("--epochs", type=int, default=20)
    training.add_argument("--batch-size", type=int, default=64)
    training.add_argument("--seed", type=int, default=42)
    training.add_argument("--width", type=int, default=128)
    training.add_argument("--layers", type=int, default=20)
    training.add_argument(
        "--learning-rate", type=float, help="Default: 0.0001 for trend, 0.0003 for endpoint"
    )
    training.add_argument("--progress", action="store_true")
    training.add_argument("--task", choices=["trend", "endpoint"], default="trend")
    training.add_argument("--reference-scale", choices=SCALES, default="month")
    training.add_argument("--move-atr", type=float, default=1.0)
    training.add_argument("--break-buffer-atr", type=float, default=0.5)
    training.add_argument("--confidence", type=float, default=0.6)
    training.add_argument("--feature-clip", type=float, default=8.0)
    training.add_argument("--speed-window", type=int, default=20)
    training.add_argument("--burst-window", type=int, default=20)
    training.add_argument("--burst-atr", type=float, default=1.0)
    training.add_argument("--burst-speed-ratio", type=float, default=2.0)
    training.add_argument(
        "--model-type", choices=["numeric", "quantized-patch"], default="quantized-patch"
    )
    training.add_argument("--bins", type=int, default=6)
    training.add_argument("--patch-size", type=int, default=5)
    training.add_argument("--patch-stride", type=int, default=2)
    training.add_argument("--category-dim", type=int, default=4)
    training.add_argument("--rsi-period", type=int, default=14)
    training.add_argument("--macd-fast", type=int, default=12)
    training.add_argument("--macd-slow", type=int, default=26)
    training.add_argument("--macd-signal", type=int, default=9)
    training.add_argument(
        "--pretrain-epochs", type=int, help="Default: 10 for quantized-patch, 0 for numeric"
    )
    training.add_argument(
        "--pretrain-learning-rate", type=float, help="Default: forecast learning rate"
    )
    training.add_argument("--pretrain-patience", type=int, default=3)

    panel_download = commands.add_parser(
        "download-many", help="Download multiple stocks and save a success/failure manifest"
    )
    panel_download.add_argument("--symbols", nargs="+", required=True)
    panel_download.add_argument("--frequency", choices=["daily", "hourly"], required=True)
    panel_download.add_argument("--output", type=Path, required=True)
    panel_download.add_argument("--period")

    inference = commands.add_parser("predict", help="Forecast from the latest completed input bar")
    inference.add_argument("--csv", type=Path, required=True)
    inference.add_argument("--run", type=Path, required=True)
    event_train = commands.add_parser(
        "event-train", help="Compare NN and boosted competing-risk event models"
    )
    event_inputs = event_train.add_mutually_exclusive_group(required=True)
    event_inputs.add_argument("--csv", type=Path, nargs="+")
    event_inputs.add_argument("--data-dir", type=Path)
    event_train.add_argument("--frequency", choices=["daily", "hourly"], required=True)
    event_train.add_argument("--output", type=Path, required=True)
    event_train.add_argument("--lookback", type=int, default=149)
    event_train.add_argument("--horizons", type=int, nargs="+")
    event_train.add_argument("--pullback-fraction", type=float, default=0.25)
    event_train.add_argument("--min-pullback-atr", type=float, default=0.25)
    event_train.add_argument("--max-pullback-fraction", type=float, default=0.75)
    event_train.add_argument("--barrier-buffer-atr", type=float, default=0.25)
    event_train.add_argument("--burst-atr", type=float, default=1.0)
    event_train.add_argument("--burst-speed-ratio", type=float, default=2.0)
    event_train.add_argument("--burst-window", type=int, default=20)
    event_train.add_argument("--speed-window", type=int, default=20)
    event_train.add_argument("--nn-widths", type=int, nargs="+", default=[16, 32, 64])
    event_train.add_argument("--tree-iterations", type=int, nargs="+", default=[50, 100, 200])
    event_train.add_argument("--nn-epochs", type=int, default=80)
    event_train.add_argument("--seed", type=int, default=42)
    event_train.add_argument("--progress", action="store_true")
    event_predict = commands.add_parser(
        "event-predict", help="Forecast a qualifying pullback event"
    )
    event_predict.add_argument("--csv", type=Path, required=True)
    event_predict.add_argument("--run", type=Path, required=True)
    event_predict.add_argument("--model", choices=["nn", "boosted", "best"], default="best")
    path_train = commands.add_parser(
        "forecast-train", help="Compare categorical candle-word NN and boosted forecasts"
    )
    path_inputs = path_train.add_mutually_exclusive_group(required=True)
    path_inputs.add_argument("--csv", type=Path, nargs="+")
    path_inputs.add_argument("--data-dir", type=Path)
    path_train.add_argument("--frequency", choices=["daily", "hourly"], required=True)
    path_train.add_argument(
        "--target-scope",
        choices=["all", "monday"],
        default="all",
        help="Monday selects one daily candle or only Monday's first 60-minute bar, before opening.",
    )
    path_train.add_argument("--output", type=Path, required=True)
    path_train.add_argument("--lookback", type=int, default=149)
    path_train.add_argument("--nn-epochs", type=int, default=60)
    path_train.add_argument("--nn-widths", type=int, nargs="+", default=[32, 64])
    path_train.add_argument("--tree-iterations", type=int, nargs="+", default=[50, 100])
    path_train.add_argument("--progress", action="store_true")
    path_train.add_argument("--seed", type=int, default=42)
    path_predict = commands.add_parser(
        "forecast-predict", help="Refresh forecasts using latest actual completed bars"
    )
    path_predict.add_argument("--csv", type=Path, required=True)
    path_predict.add_argument("--run", type=Path, required=True)
    path_predict.add_argument(
        "--model",
        choices=[
            "nn",
            "boosted",
            "ensemble",
            "baseline",
            "persistence",
            "prior",
            "pattern",
            "best",
        ],
        default="best",
    )
    path_predict.add_argument(
        "--opening-price",
        type=float,
        help="Actual new-session opening price, without fabricated opening-bar HLC",
    )
    chart_train = commands.add_parser(
        "pattern-train", help="Research causal chart-pattern models for every weekday"
    )
    chart_inputs = chart_train.add_mutually_exclusive_group(required=True)
    chart_inputs.add_argument("--csv", type=Path, nargs="+")
    chart_inputs.add_argument("--data-dir", type=Path)
    chart_train.add_argument("--frequency", choices=["daily", "hourly"], required=True)
    chart_train.add_argument("--output", type=Path, required=True)
    chart_train.add_argument("--epochs", type=int, default=30)
    chart_train.add_argument("--seed", type=int, default=42)
    chart_predict = commands.add_parser(
        "pattern-predict", help="Predict the next weekday's daily or opening-hour candle"
    )
    chart_predict.add_argument("--csv", type=Path, required=True)
    chart_predict.add_argument("--run", type=Path, required=True)
    chart_predict.add_argument("--weekday", choices=WEEKDAYS)
    vol_train = commands.add_parser(
        "volatility-train", help="Fit the next-hour large-move probability model (no direction)"
    )
    vol_train.add_argument("--data-dir", type=Path, required=True)
    vol_train.add_argument("--output", type=Path, required=True, help="Model file to write")
    vol_eval = commands.add_parser(
        "volatility-evaluate", help="Walk-forward evaluation with sector breakdown"
    )
    vol_eval.add_argument("--data-dir", type=Path, required=True)
    vol_eval.add_argument("--output", type=Path, required=True, help="Report directory")
    vol_predict = commands.add_parser(
        "volatility-predict", help="Large-move probability for each symbol's next hourly bar"
    )
    vol_predict.add_argument("--model", type=Path, required=True)
    vol_predict.add_argument("--csv", type=Path, nargs="+", required=True)
    args = parser.parse_args()
    try:
        if args.command == "volatility-train":
            from .volatility import train as train_volatility

            result = train_volatility(args.data_dir, args.output)
        elif args.command == "volatility-evaluate":
            from .volatility import evaluate as evaluate_volatility

            result = evaluate_volatility(args.data_dir, args.output)
        elif args.command == "volatility-predict":
            from .volatility import predict as predict_volatility

            result = predict_volatility(args.model, args.csv)
        elif args.command == "download":
            result = download_prices(args.symbol, args.frequency, args.output, args.period)
        elif args.command == "download-many":
            result = download_many(args.symbols, args.frequency, args.output, args.period)
            print(json.dumps(result, indent=2, allow_nan=False))
            return 1 if result["failures"] else 0
        elif args.command == "train":
            horizons = args.horizons or ([1, 5, 20] if args.frequency == "daily" else [1, 4, 24])
            inputs = sorted(args.data_dir.glob("*.csv")) if args.data_dir else args.csv
            options = {
                "lookback": args.lookback,
                "epochs": args.epochs,
                "batch_size": args.batch_size,
                "seed": args.seed,
                "width": args.width,
                "layers": args.layers,
                "learning_rate": args.learning_rate
                if args.learning_rate is not None
                else (1e-4 if args.task == "trend" else 3e-4),
                "progress": args.progress,
            }
            if args.task == "trend":
                report = train_trend(
                    inputs,
                    args.frequency,
                    args.output,
                    horizons,
                    **options,
                    target_config=TargetConfig(
                        args.reference_scale, args.move_atr, args.break_buffer_atr
                    ),
                    confidence=args.confidence,
                    feature_clip=args.feature_clip,
                    burst_config=BurstConfig(
                        args.speed_window, args.burst_window, args.burst_atr, args.burst_speed_ratio
                    ),
                    model_type=args.model_type,
                    bins=args.bins,
                    patch_size=args.patch_size,
                    patch_stride=args.patch_stride,
                    category_dim=args.category_dim,
                    indicator_config=IndicatorConfig(
                        args.rsi_period, args.macd_fast, args.macd_slow, args.macd_signal
                    ),
                    pretrain_epochs=args.pretrain_epochs
                    if args.pretrain_epochs is not None
                    else (10 if args.model_type == "quantized-patch" else 0),
                    pretrain_learning_rate=args.pretrain_learning_rate,
                    pretrain_patience=args.pretrain_patience,
                )
            else:
                report = train(inputs, args.frequency, args.output, horizons, **options)
            result = {
                "output": str(args.output),
                "epochs_run": len(report["training_history"]),
                "model_config": report["model_config"],
                "parameter_count": report["parameter_count"],
                "instruments": list(report["per_instrument"]),
                "horizons": {
                    horizon: {
                        key: value
                        for key, value in values.items()
                        if key not in ["reliability", "temperature"]
                    }
                    for horizon, values in report["horizons"].items()
                },
                "limitations": report["limitations"],
            }
        elif args.command == "event-train":
            from .event_pipeline import train_events
            from .events import EventConfig

            paths = sorted(args.data_dir.glob("*.csv")) if args.data_dir else args.csv
            report = train_events(
                paths,
                args.frequency,
                args.output,
                args.horizons,
                EventConfig(
                    args.lookback,
                    args.pullback_fraction,
                    args.min_pullback_atr,
                    args.max_pullback_fraction,
                    args.barrier_buffer_atr,
                ),
                BurstConfig(
                    args.speed_window, args.burst_window, args.burst_atr, args.burst_speed_ratio
                ),
                args.seed,
                tuple(args.nn_widths),
                tuple(args.tree_iterations),
                args.nn_epochs,
                args.progress,
            )
            result = {
                "output": str(args.output),
                "splits": report["split_description"],
                "best_validation_backend": report["best_validation_backend"],
                "test": report["test"],
                "paired_comparison": report["paired_comparison"],
            }
        elif args.command == "event-predict":
            from .event_pipeline import predict_event

            result = predict_event(args.csv, args.run, args.model)
        elif args.command == "forecast-train":
            from .path_pipeline import train_paths

            paths = sorted(args.data_dir.glob("*.csv")) if args.data_dir else args.csv
            report = train_paths(
                paths,
                args.frequency,
                args.output,
                args.lookback,
                args.nn_epochs,
                tuple(args.nn_widths),
                tuple(args.tree_iterations),
                args.progress,
                args.seed,
                target_scope=args.target_scope,
            )
            result = {
                "output": str(args.output),
                "selected_backend": report["selected_backend"],
                "validation_scores": report["validation_scores"],
                "test": report["test"],
            }
        elif args.command == "forecast-predict":
            from .path_pipeline import predict_path

            result = predict_path(args.csv, args.run, args.model, args.opening_price)
        elif args.command == "pattern-train":
            from .weekday_pipeline import train_weekday_charts

            paths = sorted(args.data_dir.glob("*.csv")) if args.data_dir else args.csv
            report = train_weekday_charts(
                paths, args.frequency, args.output, args.epochs, args.seed
            )
            result = {
                "output": str(args.output),
                "weekdays": {
                    day: {
                        "selected": values["selected"],
                        "proper_gate_passed": values["proper_gate_passed"],
                        "test": values["test"][values["selected"]],
                    }
                    for day, values in report["weekdays"].items()
                },
            }
        elif args.command == "pattern-predict":
            from .weekday_pipeline import predict_weekday_chart

            result = predict_weekday_chart(
                args.csv, args.run, WEEKDAYS.index(args.weekday) if args.weekday else None
            )
        else:
            result = predict(args.csv, args.run)
    except (ValueError, OSError, RuntimeError, KeyError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, indent=2, allow_nan=False))
    return 0
