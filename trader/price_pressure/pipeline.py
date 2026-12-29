import copy
import json
import random
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pandas as pd
import torch
from torch import nn
from torch.utils.data import ConcatDataset, DataLoader, Dataset

from .data import FEATURE_NAMES, make_features, read_prices
from .model import PriceTransformer


class Windows(Dataset):
    def __init__(self, features, labels, origins, lookback, feature_dtype=torch.float32):
        self.features = torch.as_tensor(features, dtype=feature_dtype)
        self.labels = torch.as_tensor(labels, dtype=torch.float32)
        self.origins = origins
        self.lookback = lookback

    def __len__(self):
        return len(self.origins)

    def __getitem__(self, index):
        origin = self.origins[index]
        return (
            self.features[origin - self.lookback + 1 : origin + 1],
            self.labels[origin],
        )


def make_splits(length: int, lookback: int, horizons: list[int]) -> dict[str, np.ndarray]:
    if lookback < 2 or not horizons or any(horizon < 1 for horizon in horizons):
        raise ValueError("Lookback must be >= 2 and horizons must be positive.")
    if len(set(horizons)) != len(horizons):
        raise ValueError("Horizons must be unique.")
    boundaries = [0, int(length * 0.60), int(length * 0.75), int(length * 0.85), length]
    first_origin = max(lookback - 1, max(horizons))
    origins = np.arange(first_origin, max(first_origin, length - max(horizons)))
    result = {}
    for name, start, end in zip(
        ["train", "validation", "calibration", "test"], boundaries[:-1], boundaries[1:]
    ):
        # Purge targets crossing the next partition, including the calibration/test boundary.
        selected = origins[(origins >= start) & (origins + max(horizons) < end)]
        if len(selected) < 32:
            raise ValueError(
                f"Too little data: {name} has {len(selected)} usable origins; "
                "at least 32 per partition are required. Supply more history or shorter horizons."
            )
        result[name] = selected
    return result


def targets(close: np.ndarray, horizons: list[int]) -> np.ndarray:
    labels = np.zeros((len(close), len(horizons)), dtype=np.float32)
    for column, horizon in enumerate(horizons):
        labels[:-horizon, column] = close[horizon:] > close[:-horizon]
    return labels


def configure_runtime(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.set_num_threads(min(4, torch.get_num_threads()))
    torch.use_deterministic_algorithms(True)


def collect_logits(model: PriceTransformer, loader: DataLoader) -> np.ndarray:
    model.eval()
    with torch.no_grad():
        return torch.cat([model(x) for x, _ in loader]).numpy()


def probabilities(logits: np.ndarray, temperatures: np.ndarray) -> np.ndarray:
    scaled = np.clip(logits / temperatures, -50, 50)
    return 1.0 / (1.0 + np.exp(-scaled))


def fit_temperatures(logits: np.ndarray, labels: np.ndarray) -> np.ndarray:
    # A bounded, deterministic search avoids unstable calibration on small samples.
    grid = np.geomspace(0.25, 16.0, 100)
    result = []
    for column in range(labels.shape[1]):
        losses = [
            metrics(labels[:, column], probabilities(logits[:, column], value))["log_loss"]
            for value in grid
        ]
        result.append(float(grid[int(np.argmin(losses))]))
    return np.asarray(result)


def metrics(labels: np.ndarray, probability: np.ndarray) -> dict:
    probability = np.clip(probability.astype(np.float64), 1e-7, 1 - 1e-7)
    return {
        "brier": float(np.mean((probability - labels) ** 2)),
        "log_loss": float(
            -np.mean(labels * np.log(probability) + (1 - labels) * np.log(1 - probability))
        ),
        "accuracy": float(np.mean((probability >= 0.5) == labels)),
        "mean_p_up": float(probability.mean()),
    }


def reliability(labels: np.ndarray, probability: np.ndarray) -> list[dict]:
    bins = []
    for low, high in zip(np.linspace(0, 1, 6)[:-1], np.linspace(0, 1, 6)[1:]):
        mask = (probability >= low) & (probability < high if high < 1 else probability <= high)
        if mask.any():
            bins.append(
                {
                    "lower": float(low),
                    "upper": float(high),
                    "count": int(mask.sum()),
                    "mean_p_up": float(probability[mask].mean()),
                    "observed_up_fraction": float(labels[mask].mean()),
                }
            )
    return bins


def write_json(path: Path, content: dict) -> None:
    path.write_text(json.dumps(content, indent=2, allow_nan=False) + "\n", encoding="utf-8")


@dataclass
class Panel:
    name: str
    features: np.ndarray
    aligned: pd.DataFrame
    labels: np.ndarray
    splits: dict[str, np.ndarray]


def prepare_panels(
    paths: list[Path],
    frequency: str,
    lookback: int,
    horizons: list[int],
    feature_builder: Callable[[pd.DataFrame], tuple[np.ndarray, pd.DataFrame]] | None = None,
    target_builder: Callable[[pd.DataFrame], np.ndarray] | None = None,
) -> list[Panel]:
    if not paths or len({path.stem for path in paths}) != len(paths):
        raise ValueError("Supply price files with unique instrument filenames.")
    panels = []
    for path in paths:
        builder = feature_builder or make_features
        features, aligned = builder(read_prices(path, frequency))
        splits = make_splits(len(features), lookback, horizons)
        panels.append(
            Panel(
                path.stem,
                features,
                aligned,
                target_builder(aligned)
                if target_builder
                else targets(aligned["close"].to_numpy(), horizons),
                splits,
            )
        )
    if len(panels) == 1:
        return panels
    calendar = pd.DatetimeIndex(
        sorted(set().union(*(set(panel.aligned["timestamp"]) for panel in panels)))
    )
    boundaries = [
        calendar[0],
        calendar[int(len(calendar) * 0.60)],
        calendar[int(len(calendar) * 0.75)],
        calendar[int(len(calendar) * 0.85)],
        calendar[-1] + pd.Timedelta(nanoseconds=1),
    ]
    for panel in panels:
        stamps = pd.DatetimeIndex(panel.aligned["timestamp"])
        origins = np.arange(max(lookback - 1, max(horizons)), len(stamps) - max(horizons))
        panel.splits = {}
        for name, start, end in zip(
            ["train", "validation", "calibration", "test"], boundaries[:-1], boundaries[1:]
        ):
            selected = origins[
                (stamps[origins] >= start)
                & (stamps[origins] < end)
                & (stamps[origins + max(horizons)] < end)
            ]
            if len(selected) < 32:
                raise ValueError(
                    f"{panel.name}: {name} has only {len(selected)} origins under shared "
                    "calendar cutoffs. Supply histories covering the same period."
                )
            panel.splits[name] = selected
    return panels


def describe_splits(panels: list[Panel], horizons: list[int]) -> dict:
    return {
        name: {
            "origins": sum(len(panel.splits[name]) for panel in panels),
            "first_origin": str(
                min(panel.aligned["timestamp"].iloc[int(panel.splits[name][0])] for panel in panels)
            ),
            "last_origin": str(
                max(
                    panel.aligned["timestamp"].iloc[int(panel.splits[name][-1])] for panel in panels
                )
            ),
            "last_target": str(
                max(
                    panel.aligned["timestamp"].iloc[int(panel.splits[name][-1]) + max(horizons)]
                    for panel in panels
                )
            ),
        }
        for name in panels[0].splits
    }


def evaluate_horizons(
    panels: list[Panel], horizons: list[int], temperatures: np.ndarray, predicted: np.ndarray
) -> dict:
    results = {}
    for column, horizon in enumerate(horizons):
        all_labels, base_probabilities, momentum_probabilities = [], [], []
        for panel in panels:
            close = panel.aligned["close"].to_numpy()
            train_origins, test_origins = panel.splits["train"], panel.splits["test"]
            y_train = panel.labels[train_origins, column]
            all_labels.append(panel.labels[test_origins, column])
            base_rate = float((y_train.sum() + 1) / (len(y_train) + 2))
            base_probabilities.append(np.full(len(test_origins), base_rate))
            past_up = close[train_origins] > close[train_origins - horizon]
            test_past_up = close[test_origins] > close[test_origins - horizon]
            conditional = {}
            for direction in [False, True]:
                subset = y_train[past_up == direction]
                conditional[direction] = float((subset.sum() + 1) / (len(subset) + 2))
            momentum_probabilities.append(
                np.array([conditional[bool(item)] for item in test_past_up])
            )
        y_test = np.concatenate(all_labels)
        baseline = metrics(y_test, np.concatenate(base_probabilities))
        momentum = metrics(y_test, np.concatenate(momentum_probabilities))
        neutral = metrics(y_test, np.full(len(y_test), 0.5))
        transformer = metrics(y_test, predicted[:, column])
        results[str(horizon)] = {
            "test_origins": len(y_test),
            "observed_up_fraction": float(y_test.mean()),
            "temperature": float(temperatures[column]),
            "transformer": transformer,
            "training_base_rate": baseline,
            "conditional_momentum": momentum,
            "neutral_50_50": neutral,
            "beats_both_baselines_on_brier": transformer["brier"]
            < min(baseline["brier"], momentum["brier"]),
            "beats_all_baselines_on_brier": transformer["brier"]
            < min(baseline["brier"], momentum["brier"], neutral["brier"]),
            "reliability": reliability(y_test, predicted[:, column]),
        }
    return results


def train(
    csv: Path | list[Path],
    frequency: str,
    output: Path,
    horizons: list[int],
    lookback: int = 64,
    epochs: int = 20,
    batch_size: int = 64,
    seed: int = 42,
    width: int = 128,
    layers: int = 20,
    learning_rate: float = 3e-4,
    progress: bool = False,
) -> dict:
    if epochs < 1 or batch_size < 1:
        raise ValueError("Epochs and batch size must be positive.")
    if output.exists() and any(output.iterdir()):
        raise ValueError("Output directory is not empty. Use a new directory for each experiment.")
    if not np.isfinite(learning_rate) or learning_rate <= 0:
        raise ValueError("Learning rate must be finite and positive.")
    configure_runtime(seed)
    paths = [csv] if isinstance(csv, Path) else csv
    panels = prepare_panels(paths, frequency, lookback, horizons)
    training_features = np.concatenate(
        [panel.features[: int(panel.splits["train"][-1]) + 1] for panel in panels]
    )
    mean = training_features.mean(axis=0)
    std = np.maximum(training_features.std(axis=0), 1e-6)
    loaders = {
        name: DataLoader(
            ConcatDataset(
                [
                    Windows(
                        (panel.features - mean) / std,
                        panel.labels,
                        panel.splits[name],
                        lookback,
                    )
                    for panel in panels
                ]
            ),
            batch_size=batch_size,
            shuffle=name == "train",
        )
        for name in panels[0].splits
    }
    split_labels = {
        name: np.concatenate([panel.labels[panel.splits[name]] for panel in panels])
        for name in panels[0].splits
    }
    model_config = {
        "feature_count": len(FEATURE_NAMES),
        "lookback": lookback,
        "horizon_count": len(horizons),
        "width": width,
        "layers": layers,
        "dropout": 0.1,
    }
    model = PriceTransformer(**model_config)
    optimizer = torch.optim.AdamW(model.parameters(), lr=learning_rate, weight_decay=0.01)
    criterion = nn.BCEWithLogitsLoss()
    best_loss = float("inf")
    best_state = None
    stale = 0
    history = []
    output.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    last_progress = started
    for epoch in range(epochs):
        model.train()
        total_loss = 0.0
        for batch, (x, y) in enumerate(loaders["train"]):
            optimizer.zero_grad()
            loss = criterion(model(x), y)
            if not torch.isfinite(loss):
                raise ValueError("Training diverged: nonfinite loss.")
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            total_loss += float(loss.detach()) * len(x)
            if progress and time.monotonic() - last_progress >= 30:
                update = {
                    "status": "training",
                    "epoch": epoch + 1,
                    "batch": batch + 1,
                    "batches_per_epoch": len(loaders["train"]),
                    "elapsed_seconds": round(time.monotonic() - started, 1),
                }
                write_json(output / "progress.json", update)
                print(json.dumps(update), file=sys.stderr, flush=True)
                last_progress = time.monotonic()
        val_logits = collect_logits(model, loaders["validation"])
        val_loss = float(
            criterion(torch.from_numpy(val_logits), torch.from_numpy(split_labels["validation"]))
        )
        history.append(
            {
                "epoch": epoch + 1,
                "train_loss": total_loss / len(loaders["train"].dataset),
                "validation_loss": val_loss,
                "elapsed_seconds": round(time.monotonic() - started, 1),
            }
        )
        if val_loss < best_loss - 1e-5:
            best_loss = val_loss
            best_state = copy.deepcopy(model.state_dict())
            stale = 0
            torch.save(best_state, output / "checkpoint.pt")
        else:
            stale += 1
        write_json(
            output / "progress.json",
            {"status": "training", "completed_epochs": epoch + 1, "history": history},
        )
        if progress:
            print(json.dumps(history[-1]), file=sys.stderr, flush=True)
        if stale >= 5:
            break
    if best_state is None:
        raise ValueError("No finite validation checkpoint was produced.")
    model.load_state_dict(best_state)
    calibration_logits = collect_logits(model, loaders["calibration"])
    temperatures = fit_temperatures(calibration_logits, split_labels["calibration"])
    test_logits = collect_logits(model, loaders["test"])
    test_probabilities = probabilities(test_logits, temperatures)
    results = evaluate_horizons(panels, horizons, temperatures, test_probabilities)
    split_report = describe_splits(panels, horizons)
    per_instrument = {}
    offset = 0
    for panel in panels:
        count = len(panel.splits["test"])
        per_instrument[panel.name] = {
            "bars_after_feature_warmup": len(panel.features),
            "splits": describe_splits([panel], horizons),
            "horizons": evaluate_horizons(
                [panel], horizons, temperatures, test_probabilities[offset : offset + count]
            ),
        }
        offset += count
    report = {
        "frequency": frequency,
        "horizon_unit": "observed trading bars, not elapsed clock hours or calendar days",
        "target": "future adjusted close > current adjusted close; ties count as not-up",
        "input_features": FEATURE_NAMES,
        "split_method": (
            "chronological 60/15/10/15 using shared calendar cutoffs across instruments; "
            "labels purged at every boundary; windows never cross instruments"
        ),
        "splits": split_report,
        "horizons": results,
        "per_instrument": per_instrument,
        "model_config": model_config,
        "parameter_count": sum(parameter.numel() for parameter in model.parameters()),
        "training_history": history,
        "limitations": [
            "Direction probabilities do not establish coordinated trading or hidden intentions.",
            "A single held-out period does not establish a persistent or profitable edge.",
            "Overlapping targets are dependent; sample counts are not independent trial counts.",
            "No execution or transaction-cost backtest is included.",
            "Calibration is estimated on a separate historical period and can drift.",
            "Public hourly history is limited; adjusted data is not a point-in-time archive.",
            "The selected present-day stock universe introduces selection/survivorship bias.",
            "Previously examined GOOG test periods are not a fresh holdout for this experiment.",
        ],
    }
    metadata = {
        "format_version": 1,
        "frequency": frequency,
        "horizons": horizons,
        "model_config": model_config,
        "feature_names": FEATURE_NAMES,
        "mean": mean.tolist(),
        "std": std.tolist(),
        "temperatures": temperatures.tolist(),
        "training_data_last_timestamp": str(
            max(panel.aligned["timestamp"].iloc[-1] for panel in panels)
        ),
        "instruments": [panel.name for panel in panels],
        "input_paths": [str(path) for path in paths],
        "learning_rate": learning_rate,
        "seed": seed,
    }
    output.mkdir(parents=True, exist_ok=True)
    torch.save(best_state, output / "model.pt")
    write_json(output / "metadata.json", metadata)
    write_json(output / "report.json", report)
    predictions = pd.concat(
        [
            pd.DataFrame(
                {
                    "timestamp": panel.aligned["timestamp"].iloc[panel.splits["test"]].to_numpy(),
                    "instrument": panel.name,
                }
            )
            for panel in panels
        ],
        ignore_index=True,
    )
    for column, horizon in enumerate(horizons):
        predictions[f"p_up_{horizon}"] = test_probabilities[:, column]
        predictions[f"actual_up_{horizon}"] = split_labels["test"][:, column]
    predictions.to_csv(output / "test_predictions.csv", index=False)
    write_json(
        output / "progress.json",
        {"status": "completed", "completed_epochs": len(history), "history": history},
    )
    return report


def predict(csv: Path, run: Path) -> dict:
    metadata = json.loads((run / "metadata.json").read_text(encoding="utf-8"))
    if metadata.get("format_version") in (2, 3, 4, 5, 6):
        from .trend_pipeline import predict_trend

        return predict_trend(csv, run, metadata)
    if metadata["format_version"] != 1 or metadata["feature_names"] != FEATURE_NAMES:
        raise ValueError("Unsupported model artifact or feature schema.")
    configure_runtime(metadata["seed"])
    frame = read_prices(csv, metadata["frequency"])
    features, aligned = make_features(frame)
    lookback = metadata["model_config"]["lookback"]
    if len(features) < lookback:
        raise ValueError(f"Prediction requires at least {lookback + 20} historical bars.")
    normalized = (features[-lookback:] - np.array(metadata["mean"])) / np.array(metadata["std"])
    model = PriceTransformer(**metadata["model_config"])
    model.load_state_dict(torch.load(run / "model.pt", map_location="cpu", weights_only=True))
    model.eval()
    with torch.no_grad():
        logits = model(torch.tensor(normalized[None], dtype=torch.float32)).numpy()[0]
    probability = probabilities(logits, np.array(metadata["temperatures"]))
    as_of = aligned["timestamp"].iloc[-1]
    evaluation_end = pd.Timestamp(metadata["training_data_last_timestamp"])
    return {
        "as_of": str(as_of),
        "frequency": metadata["frequency"],
        "horizon_unit": "observed trading bars",
        "strictly_after_training_and_evaluation_data": bool(as_of > evaluation_end),
        "forecasts": [
            {
                "horizon": horizon,
                "p_up": float(value),
                "p_not_up": float(1 - value),
            }
            for horizon, value in zip(metadata["horizons"], probability)
        ],
        "interpretation": (
            "Estimated direction probabilities, not evidence of participant intentions. "
            "Horizons are marginal forecasts, not probabilities of an entire price path. "
            "If as_of is not after training/evaluation data, this is a replay, not a live test. "
            "Supply completed bars only."
        ),
    }
