import json
import pickle
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np
import pandas as pd
import sklearn
import torch

from .burst import BurstConfig
from .data import read_prices
from .event_models import EventNetwork, predict_hazards, train_boosted, train_network
from .event_sessions import TIME_FEATURE_NAMES, event_schedules, forecast_schedule
from .events import (
    EVENT_FEATURE_NAMES,
    EVENT_NAMES,
    EventConfig,
    event_targets,
    extract_events,
    hazard_distribution,
    risk_rows,
    survival_nll,
)
from .pipeline import configure_runtime, prepare_panels, write_json
from .quantization import FeatureQuantizer
from .scaling import FeatureScaler
from .trend import make_trend_features


@dataclass
class EventData:
    features: np.ndarray
    outcomes: np.ndarray
    durations: np.ndarray
    records: pd.DataFrame
    splits: dict[str, np.ndarray]
    schedules: np.ndarray
    excluded_schedule_events: int


def prepare_events(paths, frequency, horizons, config, burst):
    panels = prepare_panels(
        paths,
        frequency,
        config.lookback,
        horizons,
        feature_builder=lambda frame: make_trend_features(
            frame,
            frequency,
            burst_config=burst,
            include_indicators=True,
        ),
        target_builder=lambda frame: np.zeros((len(frame), 1), dtype=np.float32),
    )
    vectors, outcomes, durations, tables, schedules = [], [], [], [], []
    excluded = 0
    partitions = {name: [] for name in panels[0].splits}
    offset = 0
    for panel in panels:
        features, records = extract_events(panel.features, panel.aligned, config, burst)
        eligible = np.isin(records["origin"], np.concatenate(list(panel.splits.values())))
        features, records = features[eligible], records.loc[eligible].reset_index(drop=True)
        schedule, complete = event_schedules(
            panel.aligned["timestamp"],
            records["origin"].to_numpy(dtype=int),
            max(horizons),
            frequency,
        )
        excluded += int((~complete).sum())
        features, records, schedule = (
            features[complete],
            records.loc[complete].reset_index(drop=True),
            schedule[complete],
        )
        y, t = event_targets(panel.aligned, records, max(horizons))
        for name, origins in panel.splits.items():
            partitions[name].append(np.flatnonzero(np.isin(records["origin"], origins)) + offset)
        records["instrument"] = panel.name
        records["last_target"] = (
            panel.aligned["timestamp"]
            .iloc[records["origin"].to_numpy(dtype=int) + max(horizons)]
            .to_numpy()
        )
        vectors.append(features)
        outcomes.append(y)
        durations.append(t)
        tables.append(records)
        schedules.append(schedule)
        offset += len(records)
    data = EventData(
        np.concatenate(vectors),
        np.concatenate(outcomes),
        np.concatenate(durations),
        pd.concat(tables, ignore_index=True),
        {name: np.concatenate(indices) for name, indices in partitions.items()},
        np.concatenate(schedules),
        excluded,
    )
    for name, minimum in (("train", 64), ("validation", 24), ("calibration", 24), ("test", 24)):
        if len(data.splits[name]) < minimum:
            raise ValueError(
                f"Too few eligible {name} events: {len(data.splits[name])}; need {minimum}. "
                "Supply more history/instruments or explicitly change event thresholds."
            )
    train = data.splits["train"]
    counts = np.bincount(data.outcomes[train], minlength=3)
    if min(counts[1:]) < 10:
        raise ValueError("Need at least 10 training continuations and reversals.")
    return data


def apply_temperature(hazards, temperature):
    logits = np.log(hazards.clip(1e-12, 1)) / temperature
    logits -= logits.max(axis=-1, keepdims=True)
    values = np.exp(logits)
    return values / values.sum(axis=-1, keepdims=True)


def fit_temperature(hazards, outcomes, durations):
    grid = np.geomspace(0.5, 4, 31)
    losses = [
        survival_nll(apply_temperature(hazards, value), outcomes, durations) for value in grid
    ]
    return float(grid[int(np.argmin(losses))])


def empirical_hazards(train_states, outcomes, durations, test_states, horizon, conditional=False):
    closer = train_states[:, -2] <= train_states[:, -1]
    target_closer = test_states[:, -2] <= test_states[:, -1]
    rows, labels, event_ids = risk_rows(train_states, outcomes, durations, horizon)
    result = np.empty((len(test_states), horizon, 3))
    for step in range(1, horizon + 1):
        at_risk = rows[:, train_states.shape[1]] == step
        global_counts = np.bincount(labels[at_risk], minlength=3) + 1
        global_probability = global_counts / global_counts.sum()
        result[:, step - 1] = global_probability
        if conditional:
            for group in (False, True):
                mask = at_risk & (closer[event_ids] == group)
                if mask.sum() >= 10:
                    counts = np.bincount(labels[mask], minlength=3) + 1
                    result[target_closer == group, step - 1] = counts / counts.sum()
    return result


def event_metrics(outcomes, probabilities, confidence=0.6):
    if not len(outcomes):
        return {"samples": 0, "reason": "No eligible events for this instrument."}
    chosen = probabilities.argmax(axis=1)
    correct = chosen == outcomes
    selected = (chosen != 0) & (probabilities.max(axis=1) >= confidence)
    return {
        "samples": len(outcomes),
        "accuracy": float(correct.mean()),
        "balanced_accuracy": float(
            np.mean([correct[outcomes == c].mean() for c in np.unique(outcomes)])
        ),
        "log_loss": float(
            -np.log(probabilities[np.arange(len(outcomes)), outcomes].clip(1e-12, 1)).mean()
        ),
        "brier": float(np.square(probabilities - np.eye(3)[outcomes]).sum(axis=1).mean()),
        "actual_class_fractions": {
            name: float((outcomes == i).mean()) for i, name in enumerate(EVENT_NAMES)
        },
        "predicted_class_fractions": {
            name: float((chosen == i).mean()) for i, name in enumerate(EVENT_NAMES)
        },
        "selective_event": {
            "threshold": confidence,
            "samples": int(selected.sum()),
            "coverage": float(selected.mean()),
            "accuracy": float(correct[selected].mean()) if selected.any() else None,
        },
    }


def evaluate_events(hazards, outcomes, durations, horizons, schedule=None, frequency="daily"):
    probabilities, incidence, survival_before = hazard_distribution(hazards)
    results = {}
    for horizon in horizons:
        actual = np.where(durations <= horizon, outcomes, 0)
        values = event_metrics(actual, probabilities[:, horizon - 1])
        if len(outcomes):
            time_mass = incidence[:, :horizon].sum(axis=-1)
            resolved_probability = time_mass.sum(axis=-1)
            conditional_time = (
                time_mass @ np.arange(1, horizon + 1) / resolved_probability.clip(1e-12)
            )
            resolved = actual != 0
            values["timing"] = {
                "restricted_time_mae_bars": float(
                    np.abs(
                        survival_before[:, :horizon].sum(axis=1) - np.minimum(durations, horizon)
                    ).mean()
                ),
                "resolved_events": int(resolved.sum()),
                "conditional_time_mae_bars": float(
                    np.abs(conditional_time[resolved] - durations[resolved]).mean()
                )
                if resolved.any()
                else None,
            }
            if frequency == "hourly":
                minutes = schedule[:, :horizon, 4] * 30
                actual_minutes = (minutes * (np.arange(horizon)[None] < durations[:, None])).sum(
                    axis=1
                )
                values["timing"]["restricted_time_mae_trading_minutes"] = float(
                    np.abs(
                        (survival_before[:, :horizon] * minutes).sum(axis=1) - actual_minutes
                    ).mean()
                )
        results[str(horizon)] = values
    return results


def paired_comparison(
    nn_hazards, tree_hazards, outcomes, durations, records, horizons, frequency, seed
):
    nn_prob = hazard_distribution(nn_hazards)[0]
    tree_prob = hazard_distribution(tree_hazards)[0]
    dates = pd.to_datetime(records["timestamp"], utc=True).dt.tz_localize(None)
    periods = dates.dt.to_period("M" if frequency == "daily" else "W-FRI").astype(str)
    groups = [np.flatnonzero(periods.to_numpy() == value) for value in sorted(periods.unique())]
    rng = np.random.default_rng(seed)
    result = {}
    for horizon in horizons:
        actual = np.where(durations <= horizon, outcomes, 0)
        rows = np.arange(len(actual))
        differences = -np.log(nn_prob[rows, horizon - 1, actual].clip(1e-12, 1)) + np.log(
            tree_prob[rows, horizon - 1, actual].clip(1e-12, 1)
        )
        interval = None
        if len(groups) >= 6:
            sums = np.array([differences[group].sum() for group in groups])
            counts = np.array([len(group) for group in groups])
            draws = rng.integers(0, len(groups), size=(500, len(groups)))
            estimates = sums[draws].sum(axis=1) / counts[draws].sum(axis=1)
            interval = np.quantile(estimates, [0.025, 0.975]).tolist()
        result[str(horizon)] = {
            "nn_minus_boosted_log_loss": float(differences.mean()),
            "calendar_block_unit": "month" if frequency == "daily" else "week",
            "calendar_blocks": len(groups),
            "bootstrap_95_percent_interval": interval,
            "interpretation": "Negative favors NN; resampling groups stocks by calendar block.",
        }
    return result


def train_events(
    paths: Path | list[Path],
    frequency: str,
    output: Path,
    horizons: list[int] | None = None,
    config: EventConfig | None = None,
    burst: BurstConfig | None = None,
    seed: int = 42,
    nn_widths: tuple[int, ...] = (16, 32, 64),
    tree_iterations: tuple[int, ...] = (50, 100, 200),
    nn_epochs: int = 80,
    progress: bool = False,
):
    config, burst = config or EventConfig(), burst or BurstConfig()
    config.validate()
    burst.validate()
    horizons = horizons or ([1, 5, 15] if frequency == "daily" else [1])
    if (
        not nn_widths
        or min(nn_widths) < 1
        or not tree_iterations
        or min(tree_iterations) < 1
        or nn_epochs < 1
    ):
        raise ValueError("Provide positive model widths, iteration counts and training epochs.")
    if output.exists() and any(output.iterdir()):
        raise ValueError("Output directory is not empty; use a fresh event experiment directory.")
    configure_runtime(seed)
    torch.set_num_threads(min(2, torch.get_num_threads()))
    data = prepare_events(
        [paths] if isinstance(paths, Path) else paths, frequency, horizons, config, burst
    )
    training = data.splits["train"]
    scaler = FeatureScaler.fit(data.features[training], EVENT_FEATURE_NAMES)
    quantizer = FeatureQuantizer.fit(
        scaler.transform(data.features[training]), EVENT_FEATURE_NAMES, 6
    )
    states = quantizer.transform(scaler.transform(data.features))
    parts = {
        name: (states[index], data.outcomes[index], data.durations[index])
        for name, index in data.splits.items()
    }
    horizon = max(horizons)
    output.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    models, selected, tuning = {}, {}, {"nn": [], "boosted": []}
    for backend, candidates in (("nn", nn_widths), ("boosted", tree_iterations)):
        best_loss = float("inf")
        for candidate in candidates:
            update = {
                "status": "training",
                "backend": backend,
                "candidate": candidate,
                "elapsed_seconds": round(time.monotonic() - started, 1),
            }
            write_json(output / "progress.json", update)
            if progress:
                print(json.dumps(update), file=sys.stderr, flush=True)
            configure_runtime(seed)
            torch.set_num_threads(min(2, torch.get_num_threads()))
            if backend == "nn":
                model, details = train_network(
                    *parts["train"],
                    *parts["validation"],
                    6,
                    horizon,
                    candidate,
                    nn_epochs,
                    train_schedule=data.schedules[training],
                    validation_schedule=data.schedules[data.splits["validation"]],
                )
            else:
                model, details = train_boosted(
                    *parts["train"],
                    *parts["validation"],
                    horizon,
                    candidate,
                    seed,
                    train_schedule=data.schedules[training],
                    validation_schedule=data.schedules[data.splits["validation"]],
                )
            tuning[backend].append(details)
            if details["validation_event_nll"] < best_loss:
                best_loss, models[backend], selected[backend] = (
                    details["validation_event_nll"],
                    model,
                    details,
                )
    calibration = data.splits["calibration"]
    testing = data.splits["test"]
    temperatures, test_hazards, results = {}, {}, {}
    for backend, model in models.items():
        raw_calibration = predict_hazards(
            model, states[calibration], horizon, schedule=data.schedules[calibration]
        )
        temperature = fit_temperature(
            raw_calibration, data.outcomes[calibration], data.durations[calibration]
        )
        temperatures[backend] = temperature
        test_hazards[backend] = predict_hazards(
            model, states[testing], horizon, temperature, data.schedules[testing]
        )
        results[backend] = evaluate_events(
            test_hazards[backend],
            data.outcomes[testing],
            data.durations[testing],
            horizons,
            data.schedules[testing],
            frequency,
        )
    baselines = {}
    for name, conditional in (("training_hazards", False), ("distance_conditioned_hazards", True)):
        hazards = empirical_hazards(
            data.features[training],
            data.outcomes[training],
            data.durations[training],
            data.features[testing],
            horizon,
            conditional,
        )
        baselines[name] = evaluate_events(
            hazards,
            data.outcomes[testing],
            data.durations[testing],
            horizons,
            data.schedules[testing],
            frequency,
        )
    always = np.tile([0.0, 1.0, 0.0], (len(testing), 1))
    baselines["always_continuation"] = {
        str(h): event_metrics(
            np.where(data.durations[testing] <= h, data.outcomes[testing], 0), always
        )
        for h in horizons
    }
    best_backend = min(selected, key=lambda name: selected[name]["validation_event_nll"])
    metadata = {
        "event_format_version": 1,
        "task": "event-competing-risks",
        "frequency": frequency,
        "horizons": horizons,
        "config": asdict(config),
        "burst_config": asdict(burst),
        "feature_names": EVENT_FEATURE_NAMES,
        "feature_scaler": scaler.metadata(),
        "quantizer": quantizer.metadata(),
        "models": {
            backend: {k: v for k, v in details.items() if k != "history"}
            for backend, details in selected.items()
        },
        "temperatures": temperatures,
        "best_validation_backend": best_backend,
        "seed": seed,
        "sklearn_version": sklearn.__version__,
        "time_feature_names": TIME_FEATURE_NAMES,
        "hourly_calendar": "XNYS regular sessions; scheduled holidays, early closes and DST",
    }
    split_description = {}
    for name, index in data.splits.items():
        table = data.records.iloc[index]
        split_description[name] = {
            "events": len(index),
            "first_origin": str(table["timestamp"].min()),
            "last_origin": str(table["timestamp"].max()),
            "last_target": str(table["last_target"].max()),
            "class_counts": dict(
                zip(EVENT_NAMES, np.bincount(data.outcomes[index], minlength=3).tolist())
            ),
        }
    per_instrument = {}
    test_records = data.records.iloc[testing].reset_index(drop=True)
    for instrument in sorted(data.records["instrument"].unique()):
        chosen = test_records["instrument"].to_numpy() == instrument
        per_instrument[instrument] = {
            backend: evaluate_events(
                hazards[chosen],
                data.outcomes[testing][chosen],
                data.durations[testing][chosen],
                horizons,
                data.schedules[testing][chosen],
                frequency,
            )
            for backend, hazards in test_hazards.items()
        }
    report = {
        "task": metadata["task"],
        "frequency": frequency,
        "config": asdict(config),
        "burst_config": asdict(burst),
        "feature_names": EVENT_FEATURE_NAMES,
        "split_description": split_description,
        "models": selected,
        "tuning": tuning,
        "excluded_incomplete_hourly_schedule_events": data.excluded_schedule_events,
        "time_feature_names": TIME_FEATURE_NAMES,
        "temperatures": temperatures,
        "best_validation_backend": best_backend,
        "calibration_class_counts": split_description["calibration"]["class_counts"],
        "test": results,
        "baselines": baselines,
        "per_instrument": per_instrument,
        "paired_comparison": paired_comparison(
            test_hazards["nn"],
            test_hazards["boosted"],
            data.outcomes[testing],
            data.durations[testing],
            test_records,
            horizons,
            frequency,
            seed,
        ),
        "limitations": [
            "Close-confirmed barrier events, not intrabar first hits, exact endpoint prices or trader intent.",
            "Unresolved means neither frozen barrier was reached by the horizon; it is right-censored.",
            "One first qualifying pullback per burst; deeper first pullbacks are excluded, not deferred.",
            "Models see identical six-bin event features and 149-bar summaries, not full sequence tokens.",
            "Previously inspected historical periods are not a fresh holdout; overlapping events/stocks are dependent.",
            "Timing is horizon-restricted; conditional timing errors use realized resolved events only.",
            "No transaction-cost, execution or profitability evaluation.",
            "Hourly targets require consecutive scheduled NYSE bars; missing/off-schedule events are counted and excluded.",
        ],
    }
    report["limitations"][3] = report["limitations"][3].replace("149", str(config.lookback))
    torch.save(models["nn"].state_dict(), output / "nn.pt")
    with (output / "boosted.pkl").open("wb") as stream:
        pickle.dump(models["boosted"], stream)
    write_json(output / "metadata.json", metadata)
    write_json(output / "report.json", report)
    recorded = test_records.copy()
    recorded["actual_outcome"] = data.outcomes[testing]
    recorded["actual_duration"] = data.durations[testing]
    for backend, hazards in test_hazards.items():
        probabilities = hazard_distribution(hazards)[0]
        for h in horizons:
            for c, name in enumerate(EVENT_NAMES):
                recorded[f"{backend}_p_{name}_{h}"] = probabilities[:, h - 1, c]
    recorded.to_csv(output / "test_predictions.csv", index=False)
    write_json(output / "progress.json", {"status": "completed", "events": len(testing)})
    return report


def predict_event(csv: Path, run: Path, backend="best"):
    metadata = json.loads((run / "metadata.json").read_text(encoding="utf-8"))
    if metadata["event_format_version"] != 1 or metadata["feature_names"] != EVENT_FEATURE_NAMES:
        raise ValueError("Unsupported event model schema.")
    backend = metadata["best_validation_backend"] if backend == "best" else backend
    if backend not in ("nn", "boosted"):
        raise ValueError("Event backend must be nn, boosted or best.")
    config, burst = EventConfig(**metadata["config"]), BurstConfig(**metadata["burst_config"])
    features, aligned = make_trend_features(
        read_prices(csv, metadata["frequency"]),
        metadata["frequency"],
        burst_config=burst,
        include_indicators=True,
    )
    vectors, records = extract_events(features, aligned, config, burst)
    result = {
        "task": "event-competing-risks",
        "backend": backend,
        "as_of": str(aligned["timestamp"].iloc[-1]),
    }
    if records.empty or int(records["origin"].iloc[-1]) != len(aligned) - 1:
        return {
            **result,
            "eligible": False,
            "reason": "Latest bar is not the first qualifying pullback of a tracked burst.",
        }
    scaler = FeatureScaler.restore(metadata["feature_scaler"])
    quantizer = FeatureQuantizer.restore(metadata["quantizer"])
    if scaler.names != EVENT_FEATURE_NAMES or quantizer.names != EVENT_FEATURE_NAMES:
        raise ValueError("Event preprocessing and feature schema disagree.")
    states = quantizer.transform(scaler.transform(vectors[-1:]))
    horizon = max(metadata["horizons"])
    if backend == "nn":
        model = EventNetwork(
            len(EVENT_FEATURE_NAMES), quantizer.bins, horizon, metadata["models"]["nn"]["width"]
        )
        model.load_state_dict(torch.load(run / "nn.pt", map_location="cpu", weights_only=True))
    else:
        if metadata["sklearn_version"] != sklearn.__version__:
            raise ValueError(
                "Boosted artifacts require the scikit-learn version used for training."
            )
        with (run / "boosted.pkl").open("rb") as stream:
            model = pickle.load(stream)
    schedule = forecast_schedule(aligned["timestamp"].iloc[-1], horizon, metadata["frequency"])
    hazards = predict_hazards(model, states, horizon, metadata["temperatures"][backend], schedule)
    probabilities, incidence, survival_before = hazard_distribution(hazards)
    event = records.iloc[-1]
    result.update(
        {
            "eligible": True,
            "burst_direction": "up" if event["direction"] > 0 else "down",
            "lookback_bars": config.lookback,
            "continuation_level": float(event["continuation_level"]),
            "reversal_level": float(event["reversal_level"]),
            "forecasts": [],
        }
    )
    for h in metadata["horizons"]:
        time_mass = incidence[0, :h].sum(axis=-1)
        total = float(time_mass.sum())
        result["forecasts"].append(
            {
                "horizon_bars": h,
                "probabilities": dict(zip(EVENT_NAMES, probabilities[0, h - 1].tolist())),
                "expected_restricted_resolution_bars": float(survival_before[0, :h].sum()),
                "expected_bars_conditional_on_resolution": float(
                    time_mass @ np.arange(1, h + 1) / total
                )
                if total > 0
                else None,
            }
        )
        if metadata["frequency"] == "hourly":
            minutes = schedule[0, :h, 4] * 30
            result["forecasts"][-1].update(
                {
                    "horizon_trading_minutes": int(minutes.sum()),
                    "expected_restricted_resolution_trading_minutes": float(
                        (survival_before[0, :h] * minutes).sum()
                    ),
                    "scheduled_opening_bars": int(schedule[0, :h, 1].sum()),
                    "scheduled_closing_bars": int(schedule[0, :h, 2].sum()),
                }
            )
    return result
