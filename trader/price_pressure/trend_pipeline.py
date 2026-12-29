import copy
import json
import sys
import time
from dataclasses import asdict
from pathlib import Path

import numpy as np
import pandas as pd
import torch
from torch import nn
from torch.utils.data import ConcatDataset, DataLoader

from .autoregression import pretrain_next_states
from .burst import BurstConfig
from .data import read_prices
from .indicators import IndicatorConfig
from .losses import masked_mean
from .model import PriceTransformer, QuantizedPatchTransformer
from .pipeline import (
    Panel,
    Windows,
    collect_logits,
    configure_runtime,
    describe_splits,
    fit_temperatures,
    metrics,
    prepare_panels,
    probabilities,
    write_json,
)
from .quantization import FeatureQuantizer
from .scaling import FeatureScaler, robust_location_scale
from .trend import (
    LEGACY_TREND_FEATURE_NAMES,
    MOVE_NAMES,
    PARENT_TREND_FEATURE_NAMES,
    QUANTIZED_TREND_FEATURE_NAMES,
    TREND_FEATURE_NAMES,
    TargetConfig,
    make_trend_features,
    make_trend_targets,
    trend_state,
)


def trend_loss(prediction: torch.Tensor, target: torch.Tensor) -> torch.Tensor:
    prediction = prediction.reshape_as(target)
    deviation = nn.functional.smooth_l1_loss(prediction[..., 0], target[..., 0])
    move = nn.functional.cross_entropy(
        prediction[..., 1:4].reshape(-1, 3), target[..., 1].long().reshape(-1), reduction="none"
    ).reshape_as(target[..., 1])
    broken = nn.functional.binary_cross_entropy_with_logits(
        prediction[..., 4], target[..., 3], reduction="none"
    )
    return deviation + masked_mean(move, target[..., 2]) + masked_mean(broken, target[..., 4])


def softmax(logits: np.ndarray, temperatures: np.ndarray) -> np.ndarray:
    scaled = logits.astype(np.float64) / temperatures[None, :, None]
    scaled -= scaled.max(axis=-1, keepdims=True)
    exp = np.exp(scaled)
    return exp / exp.sum(axis=-1, keepdims=True)


def move_metrics(labels: np.ndarray, predicted: np.ndarray, confidence: float) -> dict:
    if len(labels) == 0:
        return {"samples": 0, "accuracy": None, "reason": "No unambiguous move labels."}
    chosen = predicted.argmax(axis=1)
    correct = chosen == labels
    present = np.unique(labels)
    confident = predicted.max(axis=1) >= confidence
    directional = confident & (chosen != 1)
    return {
        "samples": len(labels),
        "accuracy": float(correct.mean()),
        "balanced_accuracy": float(np.mean([correct[labels == item].mean() for item in present])),
        "log_loss": float(
            -np.log(np.clip(predicted[np.arange(len(labels)), labels], 1e-7, 1)).mean()
        ),
        "brier": float(np.square(predicted - np.eye(3)[labels]).sum(axis=1).mean()),
        "class_fractions": {name: float((labels == i).mean()) for i, name in enumerate(MOVE_NAMES)},
        "predicted_class_fractions": {
            name: float((chosen == i).mean()) for i, name in enumerate(MOVE_NAMES)
        },
        "selective": {
            "threshold": confidence,
            "samples": int(confident.sum()),
            "coverage": float(confident.mean()),
            "accuracy": float(correct[confident].mean()) if confident.any() else None,
        },
        "selective_directional": {
            "threshold": confidence,
            "samples": int(directional.sum()),
            "coverage": float(directional.mean()),
            "accuracy": float(correct[directional].mean()) if directional.any() else None,
        },
    }


def regression_metrics(actual: np.ndarray, predicted: np.ndarray) -> dict:
    error = actual - predicted
    return {"mae_atr": float(np.abs(error).mean()), "rmse_atr": float(np.sqrt((error**2).mean()))}


def calibrate(logits: np.ndarray, labels: np.ndarray) -> tuple[np.ndarray, np.ndarray, list[dict]]:
    count = labels.shape[1]
    move_temperatures, break_temperatures = np.ones(count), np.ones(count)
    status = []
    grid = np.geomspace(0.25, 16, 100)
    for h in range(count):
        move_valid = labels[:, h, 2] > 0
        break_valid = labels[:, h, 4] > 0
        item = {"move_samples": int(move_valid.sum()), "break_samples": int(break_valid.sum())}
        if move_valid.sum() < 16:
            raise ValueError("Too few unambiguous calibration moves for a probability forecast.")
        truth = labels[move_valid, h, 1].astype(int)
        values = logits[move_valid, h, 1:4]
        losses = []
        for temperature in grid:
            probability = softmax(values[:, None], np.array([temperature]))[:, 0]
            losses.append(
                -np.log(np.clip(probability[np.arange(len(truth)), truth], 1e-7, 1)).mean()
            )
        move_temperatures[h] = grid[int(np.argmin(losses))]
        item["move_calibration"] = "temperature-fitted"
        break_truth = labels[break_valid, h, 3]
        if len(break_truth) < 16 or len(np.unique(break_truth)) < 2:
            item["break_calibration"] = "uncalibrated: insufficient sample count or class variation"
        else:
            break_temperatures[h] = fit_temperatures(
                logits[break_valid, h, 4:5], break_truth[:, None]
            )[0]
            item["break_calibration"] = "temperature-fitted"
        status.append(item)
    return move_temperatures, break_temperatures, status


def evaluate(
    panels: list[Panel],
    horizons: list[int],
    logits: np.ndarray,
    move_temperatures: np.ndarray,
    break_temperatures: np.ndarray,
    config: TargetConfig,
    confidence: float,
) -> dict:
    truth = np.concatenate([panel.labels[panel.splits["test"]] for panel in panels])
    predicted_move = softmax(logits[..., 1:4], move_temperatures)
    predicted_break = probabilities(logits[..., 4], break_temperatures)
    results = {}
    for column, horizon in enumerate(horizons):
        prior_moves, trend_moves, reversion_moves, prior_breaks, current_residual = (
            [],
            [],
            [],
            [],
            [],
        )
        for panel in panels:
            training, testing = panel.splits["train"], panel.splits["test"]
            y_train = panel.labels[training, column]
            move_valid = y_train[:, 2] > 0
            counts = np.bincount(y_train[move_valid, 1].astype(int), minlength=3) + 1
            prior_moves.append(np.tile(counts / counts.sum(), (len(testing), 1)))
            direction, _ = trend_state(panel.aligned, config)
            residual = (
                (panel.aligned["close"] - panel.aligned[config.reference_scale + "_ma"])
                / panel.aligned["atr"]
            ).to_numpy()
            current_residual.append(residual[testing])
            for grouping, destination in [
                (direction, trend_moves),
                (np.sign(-residual), reversion_moves),
            ]:
                conditional = np.zeros((len(testing), 3))
                for group in (-1, 0, 1):
                    selected = move_valid & (grouping[training] == group)
                    frequencies = np.bincount(y_train[selected, 1].astype(int), minlength=3) + 1
                    conditional[grouping[testing] == group] = frequencies / frequencies.sum()
                destination.append(conditional)
            break_valid = y_train[:, 4] > 0
            base = (y_train[break_valid, 3].sum() + 1) / (break_valid.sum() + 2)
            prior_breaks.append(np.full(len(testing), base))
        event_mask = truth[:, column, 2] > 0
        break_mask = truth[:, column, 4] > 0
        labels = truth[event_mask, column, 1].astype(int)
        actual_residual = truth[:, column, 0]
        event_result = move_metrics(labels, predicted_move[event_mask, column], confidence)
        event_result["ambiguous_samples_excluded"] = int((~event_mask).sum())
        baselines = {
            name: move_metrics(labels, np.concatenate(values)[event_mask], confidence)
            for name, values in (
                ("training_class_prior", prior_moves),
                ("trend_conditioned", trend_moves),
                ("mean_reversion_conditioned", reversion_moves),
            )
        }
        if break_mask.any():
            actual_break = truth[break_mask, column, 3]
            break_result = {
                "samples": int(break_mask.sum()),
                "positive_fraction": float(actual_break.mean()),
                "model": metrics(actual_break, predicted_break[break_mask, column]),
                "training_prior": metrics(actual_break, np.concatenate(prior_breaks)[break_mask]),
                "never_break": metrics(actual_break, np.zeros(len(actual_break))),
            }
        else:
            break_result = {"samples": 0, "reason": "No active origin trends in the test period."}
        results[str(horizon)] = {
            "move": event_result,
            "move_baselines": baselines,
            "deviation": {
                "model": regression_metrics(actual_residual, logits[:, column, 0]),
                "carry_current_deviation": regression_metrics(
                    actual_residual, np.concatenate(current_residual)
                ),
                "zero_deviation": regression_metrics(actual_residual, np.zeros(len(truth))),
            },
            "trend_break": break_result,
        }
    return results


def train_trend(
    csv: Path | list[Path],
    frequency: str,
    output: Path,
    horizons: list[int],
    lookback: int = 149,
    epochs: int = 20,
    batch_size: int = 32,
    seed: int = 42,
    width: int = 128,
    layers: int = 20,
    learning_rate: float = 1e-4,
    progress: bool = False,
    target_config: TargetConfig | None = None,
    confidence: float = 0.6,
    feature_clip: float = 8.0,
    burst_config: BurstConfig | None = None,
    model_type: str = "numeric",
    bins: int = 6,
    patch_size: int = 5,
    patch_stride: int = 2,
    category_dim: int = 4,
    indicator_config: IndicatorConfig | None = None,
    pretrain_epochs: int = 0,
    pretrain_learning_rate: float | None = None,
    pretrain_patience: int = 3,
) -> dict:
    config = target_config or TargetConfig()
    config.validate()
    burst_config = burst_config or BurstConfig()
    burst_config.validate()
    if model_type not in ("numeric", "quantized-patch"):
        raise ValueError("Model type must be numeric or quantized-patch.")
    quantized = model_type == "quantized-patch"
    if pretrain_epochs < 0 or (pretrain_epochs and not quantized):
        raise ValueError("Nonnegative pretraining epochs require a quantized-patch model.")
    autoregressive = pretrain_epochs > 0
    if autoregressive and max(horizons, default=0) < patch_stride:
        raise ValueError("Forecast horizons must cover the pretraining stride for purged targets.")
    indicator_config = indicator_config or IndicatorConfig()
    if quantized:
        indicator_config.validate()
    names = QUANTIZED_TREND_FEATURE_NAMES if quantized else TREND_FEATURE_NAMES
    if epochs < 1 or batch_size < 1 or not 0 < confidence <= 1:
        raise ValueError("Epochs/batch size must be positive and confidence must be in (0, 1].")
    if not np.isfinite(learning_rate) or learning_rate <= 0:
        raise ValueError("Learning rate must be finite and positive.")
    if output.exists() and any(output.iterdir()):
        raise ValueError("Output directory is not empty. Use a new experiment directory.")
    configure_runtime(seed)
    paths = [csv] if isinstance(csv, Path) else csv
    panels = prepare_panels(
        paths,
        frequency,
        lookback,
        horizons,
        feature_builder=lambda frame: make_trend_features(
            frame,
            frequency,
            burst_config=burst_config,
            include_indicators=quantized,
            indicator_config=indicator_config,
        ),
        target_builder=lambda frame: make_trend_targets(frame, horizons, config),
    )
    scaling = np.concatenate([panel.features[: panel.splits["train"][-1] + 1] for panel in panels])
    feature_scaler = FeatureScaler.fit(scaling, names, feature_clip)
    quantizer = (
        FeatureQuantizer.fit(feature_scaler.transform(scaling), names, bins) if quantized else None
    )
    model_inputs = []
    for panel in panels:
        normalized = feature_scaler.transform(panel.features)
        model_inputs.append(quantizer.transform(normalized) if quantized else normalized)
    training_residuals = np.concatenate(
        [panel.labels[panel.splits["train"], :, 0] for panel in panels]
    )
    target_center, target_scale = robust_location_scale(training_residuals)
    scaled_labels = []
    for panel in panels:
        values = panel.labels.copy()
        values[..., 0] = (values[..., 0] - target_center) / target_scale
        scaled_labels.append(values)
    loaders = {
        name: DataLoader(
            ConcatDataset(
                [
                    Windows(
                        inputs,
                        scaled,
                        panel.splits[name],
                        lookback,
                        feature_dtype=torch.long if quantized else torch.float32,
                    )
                    for panel, inputs, scaled in zip(panels, model_inputs, scaled_labels)
                ]
            ),
            batch_size=batch_size,
            shuffle=name == "train",
        )
        for name in panels[0].splits
    }
    labels = {
        name: np.concatenate([panel.labels[panel.splits[name]] for panel in panels])
        for name in panels[0].splits
    }
    loss_labels = {
        name: np.concatenate(
            [scaled[panel.splits[name]] for panel, scaled in zip(panels, scaled_labels)]
        )
        for name in panels[0].splits
    }
    if (labels["train"][..., 2].sum(axis=0) < 32).any():
        raise ValueError("Too few unambiguous training moves.")
    if (labels["train"][..., 4].sum(axis=0) < 32).any():
        raise ValueError(
            "Too few active training trends to learn break probabilities. "
            "Supply more history or choose another reference scale."
        )
    model_config = {
        "feature_count": len(names),
        "lookback": lookback,
        "horizon_count": len(horizons) * 5,
        "width": width,
        "layers": layers,
        "dropout": 0.1,
    }
    if quantized:
        model_config.update(
            bins=bins, patch_size=patch_size, patch_stride=patch_stride, category_dim=category_dim
        )
        if autoregressive:
            model_config.update(autoregressive=True, feature_kinds=quantizer.kinds)
    model_class = QuantizedPatchTransformer if quantized else PriceTransformer
    model = model_class(**model_config)
    best_loss, best_state, stale, history = float("inf"), None, 0, []
    output.mkdir(parents=True, exist_ok=True)
    pretraining = None
    if autoregressive:
        pretraining = pretrain_next_states(
            model,
            panels,
            model_inputs,
            names,
            output,
            pretrain_epochs,
            batch_size,
            learning_rate if pretrain_learning_rate is None else pretrain_learning_rate,
            pretrain_patience,
            progress,
        )
    optimizer = torch.optim.AdamW(model.parameters(), lr=learning_rate, weight_decay=0.01)
    started = last_update = time.monotonic()
    for epoch in range(epochs):
        model.train()
        total_loss = 0.0
        for batch, (x, y) in enumerate(loaders["train"]):
            optimizer.zero_grad()
            loss = trend_loss(model(x), y)
            if not torch.isfinite(loss):
                raise ValueError("Nonfinite multitask training loss.")
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1)
            optimizer.step()
            total_loss += float(loss.detach()) * len(x)
            if progress and time.monotonic() - last_update >= 30:
                update = {
                    "status": "training",
                    "epoch": epoch + 1,
                    "batch": batch + 1,
                    "batches_per_epoch": len(loaders["train"]),
                    "elapsed_seconds": round(time.monotonic() - started, 1),
                }
                if autoregressive:
                    update["stage"] = "fine_tuning"
                write_json(output / "progress.json", update)
                print(json.dumps(update), file=sys.stderr, flush=True)
                last_update = time.monotonic()
        validation = collect_logits(model, loaders["validation"])
        validation_loss = float(
            trend_loss(torch.tensor(validation), torch.tensor(loss_labels["validation"]))
        )
        history.append(
            {
                "epoch": epoch + 1,
                "train_loss": total_loss / len(loaders["train"].dataset),
                "validation_loss": validation_loss,
                "elapsed_seconds": round(time.monotonic() - started, 1),
            }
        )
        if validation_loss < best_loss - 1e-5:
            best_loss, best_state, stale = validation_loss, copy.deepcopy(model.state_dict()), 0
            torch.save(best_state, output / "checkpoint.pt")
        else:
            stale += 1
        update = {"status": "training", "history": history}
        if autoregressive:
            update["stage"] = "fine_tuning"
        write_json(output / "progress.json", update)
        if progress:
            print(
                json.dumps(
                    {"stage": "fine_tuning", **history[-1]} if autoregressive else history[-1]
                ),
                file=sys.stderr,
                flush=True,
            )
        if stale >= 5:
            break
    if best_state is None:
        raise ValueError("No finite validation checkpoint.")
    model.load_state_dict(best_state)
    calibration = collect_logits(model, loaders["calibration"]).reshape(-1, len(horizons), 5)
    move_t, break_t, calibration_status = calibrate(calibration, labels["calibration"])
    test_logits = collect_logits(model, loaders["test"]).reshape(-1, len(horizons), 5)
    test_logits[..., 0] = test_logits[..., 0] * target_scale + target_center
    result = evaluate(panels, horizons, test_logits, move_t, break_t, config, confidence)
    per_instrument, offset = {}, 0
    for panel in panels:
        count = len(panel.splits["test"])
        per_instrument[panel.name] = {
            "splits": describe_splits([panel], horizons),
            "horizons": evaluate(
                [panel],
                horizons,
                test_logits[offset : offset + count],
                move_t,
                break_t,
                config,
                confidence,
            ),
        }
        offset += count
    limitations = [
        "Trend/speed features describe price behavior, not evidence of manipulation.",
        "Burst/pullback inputs describe observed paths only; future reversal timing is not a new target.",
        "Move labels exclude bars with unknowable intrabar first-hit ordering.",
        "Trend-break probabilities apply only to an active trend defined at forecast origin.",
        "Future deviation is a point estimate in origin ATR units, not a probability interval.",
        "Overlapping windows/targets and correlated stocks are not independent trials.",
        "Previously inspected data is not a fresh holdout; no profitability claim or cost backtest.",
    ]
    report = {
        "task": "trend",
        "frequency": frequency,
        "input_features": names,
        "model_type": model_type,
        "target_config": asdict(config),
        "feature_config": asdict(burst_config),
        "model_config": model_config,
        "parameter_count": sum(p.numel() for p in model.parameters()),
        "splits": describe_splits(panels, horizons),
        "horizons": result,
        "per_instrument": per_instrument,
        "training_history": history,
        "calibration_status": calibration_status,
        "feature_scaler": feature_scaler.metadata(),
        "target_scaler": {"center": target_center.tolist(), "scale": target_scale.tolist()},
        "limitations": limitations,
    }
    metadata = {
        "format_version": 6 if autoregressive else 5 if quantized else 4,
        "model_type": model_type,
        "task": "trend",
        "frequency": frequency,
        "horizons": horizons,
        "feature_names": names,
        "model_config": model_config,
        "feature_scaler": feature_scaler.metadata(),
        "target_scaler": {"center": target_center.tolist(), "scale": target_scale.tolist()},
        "target_config": asdict(config),
        "feature_config": asdict(burst_config),
        "move_temperatures": move_t.tolist(),
        "break_temperatures": break_t.tolist(),
        "calibration_status": calibration_status,
        "confidence_threshold": confidence,
        "instruments": [p.name for p in panels],
        "seed": seed,
        "training_data_last_timestamp": str(max(p.aligned["timestamp"].iloc[-1] for p in panels)),
    }
    if quantized:
        report["quantizer"] = metadata["quantizer"] = quantizer.metadata()
        report["indicator_config"] = metadata["indicator_config"] = asdict(indicator_config)
    if autoregressive:
        report["pretraining"] = pretraining
        metadata["pretraining"] = {
            key: value for key, value in pretraining.items() if key != "history"
        }
    torch.save(best_state, output / "model.pt")
    write_json(output / "metadata.json", metadata)
    write_json(output / "report.json", report)
    recorded = pd.concat(
        [
            pd.DataFrame(
                {
                    "timestamp": p.aligned["timestamp"].iloc[p.splits["test"]].to_numpy(),
                    "instrument": p.name,
                }
            )
            for p in panels
        ],
        ignore_index=True,
    )
    move_p = softmax(test_logits[..., 1:4], move_t)
    break_p = probabilities(test_logits[..., 4], break_t)
    for h, horizon in enumerate(horizons):
        recorded[f"predicted_deviation_{horizon}"] = test_logits[:, h, 0]
        recorded[f"actual_deviation_{horizon}"] = labels["test"][:, h, 0]
        for i, name in enumerate(MOVE_NAMES):
            recorded[f"p_{name}_{horizon}"] = move_p[:, h, i]
        recorded[f"actual_move_{horizon}"] = labels["test"][:, h, 1]
        recorded[f"move_valid_{horizon}"] = labels["test"][:, h, 2]
        recorded[f"p_break_{horizon}"] = break_p[:, h]
        recorded[f"actual_break_{horizon}"] = labels["test"][:, h, 3]
        recorded[f"break_valid_{horizon}"] = labels["test"][:, h, 4]
    recorded.to_csv(output / "test_predictions.csv", index=False)
    write_json(output / "progress.json", {"status": "completed", "completed_epochs": len(history)})
    return report


def predict_trend(csv: Path, run: Path, metadata: dict) -> dict:
    quantized = metadata["format_version"] in (5, 6)
    include_parent = metadata["format_version"] in (3, 4, 5, 6)
    include_burst = metadata["format_version"] in (4, 5, 6)
    names = (
        QUANTIZED_TREND_FEATURE_NAMES
        if quantized
        else TREND_FEATURE_NAMES
        if include_burst
        else PARENT_TREND_FEATURE_NAMES
        if include_parent
        else LEGACY_TREND_FEATURE_NAMES
    )
    if metadata["task"] != "trend" or metadata["feature_names"] != names:
        raise ValueError("Unsupported trend artifact schema.")
    configure_runtime(metadata["seed"])
    burst_config = BurstConfig(**metadata["feature_config"]) if include_burst else None
    indicator_config = IndicatorConfig(**metadata["indicator_config"]) if quantized else None
    features, aligned = make_trend_features(
        read_prices(csv, metadata["frequency"]),
        metadata["frequency"],
        include_parent,
        include_burst,
        burst_config,
        include_indicators=quantized,
        indicator_config=indicator_config,
    )
    lookback = metadata["model_config"]["lookback"]
    if len(features) < lookback:
        raise ValueError("Too little post-warmup history for the saved trend model.")
    if include_parent:
        scaler = FeatureScaler.restore(metadata["feature_scaler"])
        if scaler.names != names:
            raise ValueError("Feature scaler and model schema disagree.")
        normalized = scaler.transform(features[-lookback:])
    else:
        normalized = (features[-lookback:] - np.array(metadata["mean"])) / np.array(metadata["std"])
    if quantized:
        if metadata["model_type"] != "quantized-patch":
            raise ValueError("Unsupported quantized model type.")
        quantizer = FeatureQuantizer.restore(metadata["quantizer"])
        if quantizer.names != names or quantizer.bins != metadata["model_config"]["bins"]:
            raise ValueError("Quantizer and model schema disagree.")
        if metadata["format_version"] == 6 and (
            not metadata["model_config"].get("autoregressive")
            or metadata["model_config"]["feature_kinds"] != quantizer.kinds
        ):
            raise ValueError("Invalid language-pretrained artifact schema.")
        normalized = quantizer.transform(normalized)
    model_class = QuantizedPatchTransformer if quantized else PriceTransformer
    model = model_class(**metadata["model_config"])
    model.load_state_dict(torch.load(run / "model.pt", map_location="cpu", weights_only=True))
    model.eval()
    with torch.no_grad():
        logits = (
            model(torch.tensor(normalized[None], dtype=torch.long if quantized else torch.float32))
            .numpy()
            .reshape(1, -1, 5)
        )
    if include_parent:
        target_scaler = metadata["target_scaler"]
        center, scale = np.array(target_scaler["center"]), np.array(target_scaler["scale"])
        if (
            center.shape != (len(metadata["horizons"]),)
            or scale.shape != center.shape
            or not np.isfinite(center).all()
            or not np.isfinite(scale).all()
            or (scale <= 0).any()
        ):
            raise ValueError("Invalid saved regression-target scaler.")
        logits[..., 0] = logits[..., 0] * scale + center
    move = softmax(logits[..., 1:4], np.array(metadata["move_temperatures"]))[0]
    broken = probabilities(logits[..., 4], np.array(metadata["break_temperatures"]))[0]
    config = TargetConfig(**metadata["target_config"])
    direction, level = trend_state(aligned, config)
    as_of = aligned["timestamp"].iloc[-1]
    result = {
        "task": "trend",
        "as_of": str(as_of),
        "frequency": metadata["frequency"],
        "horizon_unit": "observed trading bars",
        "reference_scale": config.reference_scale,
        "current_trend": "up" if direction[-1] > 0 else "down" if direction[-1] < 0 else "inactive",
        "origin_atr": float(aligned["atr"].iloc[-1]),
        "frozen_break_level": float(level[-1]),
        "strictly_after_training_and_evaluation_data": bool(
            as_of > pd.Timestamp(metadata["training_data_last_timestamp"])
        ),
        "forecasts": [
            {
                "horizon": horizon,
                "predicted_future_ma_deviation_atr": float(logits[0, h, 0]),
                "first_move_probabilities": {
                    name: float(move[h, i]) for i, name in enumerate(MOVE_NAMES)
                },
                "p_trend_break": float(broken[h]) if direction[-1] else None,
                "break_calibration": metadata["calibration_status"][h]["break_calibration"],
                "high_confidence_move": bool(
                    move[h].argmax() != 1 and move[h].max() >= metadata["confidence_threshold"]
                ),
            }
            for h, horizon in enumerate(metadata["horizons"])
        ],
        "interpretation": (
            "First move uses fixed origin-close +/- origin ATR barriers. Future MA deviation uses "
            "the MA available at the future endpoint and origin ATR. Trend break uses a frozen "
            "origin level and future closes, not hindsight swing points or trader intentions."
        ),
    }
    if include_parent:
        last = dict(zip(names, features[-1]))
        delta = float(last["parent_ma_deviation_atr"])
        velocity = float(last["parent_residual_velocity_atr"])
        trend_direction = last["parent_trend_direction"]
        if abs(velocity) < 0.01:
            motion = "stationary"
        elif abs(delta) < 0.1:
            motion = "crossing_ma"
        else:
            motion = "away_from_ma" if delta * velocity > 0 else "toward_ma"
        result["parent_context"] = {
            "timeframe": "daily" if metadata["frequency"] == "hourly" else "weekly",
            "trend": "up" if trend_direction > 0 else "down" if trend_direction < 0 else "flat",
            "speed_atr_per_parent_bar": float(last["parent_trend_speed_atr"]),
            "ma_deviation_atr": delta,
            "oscillation_position_z": float(last["parent_oscillation_position_z"]),
            "position": "near_ma" if abs(delta) < 0.1 else "above_ma" if delta > 0 else "below_ma",
            "motion": motion,
            "phase_proxy_available": bool(last["parent_phase_known"]),
        }
        monthly_direction = last["month_ma_trend_direction"]
        result["monthly_context"] = {
            "trend": "up" if monthly_direction > 0 else "down" if monthly_direction < 0 else "flat",
            "speed_atr_per_daily_bar": float(last["month_ma_speed_atr"]),
            "ma_deviation_atr": float(last["month_deviation_atr"]),
            "phase_proxy_available": bool(last["month_phase_known"]),
        }
    if include_burst:
        result["burst_context"] = {
            "burst_context_available": bool(last["burst_context_known"]),
            "burst_direction": (
                "up"
                if last["burst_direction"] > 0
                else "down"
                if last["burst_direction"] < 0
                else "none"
            ),
            "burst_age_bars": round(float(last["burst_age_fraction"]) * burst_config.burst_window),
            "burst_leg_size_atr": float(last["burst_leg_size_atr"]),
            "burst_leg_duration_bars": round(
                float(last["burst_leg_duration_fraction"]) * burst_config.burst_window
            ),
            "pullback_size_atr": float(last["pullback_size_atr"]),
            "pullback_duration_bars": round(
                float(last["pullback_duration_fraction"]) * burst_config.burst_window
            ),
            "pullback_retracement_ratio": float(last["pullback_retracement_ratio"]),
            "pullback_duration_ratio": float(last["pullback_duration_ratio"]),
            "pullback_speed_ratio": float(last["pullback_speed_ratio"]),
            "pullback_recovery_fraction": float(last["pullback_recovery_fraction"]),
        }
    if quantized:
        result["representation"] = {
            "type": "quantized-patch",
            "bins": quantizer.bins,
            "lookback_bars": lookback,
            "patch_bars": metadata["model_config"]["patch_size"],
            "stride_bars": metadata["model_config"]["patch_stride"],
            "tokens": model.position.shape[1],
        }
        result["indicator_context"] = {
            "rsi": float(last["rsi"]) * 100,
            "rsi_period": indicator_config.rsi_period,
            "rsi_regime": "overbought"
            if last["rsi_regime"] > 0
            else "oversold"
            if last["rsi_regime"] < 0
            else "neutral",
            "macd_atr": float(last["macd_atr"]),
            "macd_signal_atr": float(last["macd_signal_atr"]),
            "macd_histogram_atr": float(last["macd_histogram_atr"]),
        }
        if metadata["format_version"] == 6:
            result["representation"]["pretraining"] = "causal-next-state"
    return result
