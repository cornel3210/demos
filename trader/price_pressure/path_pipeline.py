import json
import pickle
import sys
import time
from pathlib import Path

import numpy as np
import pandas as pd
import sklearn
import torch

from .candle_states import LADDER_SPEC, symbolic_bars
from .data import read_prices
from .event_sessions import TIME_FEATURE_NAMES
from .monday_context import MONDAY_NAMES, MondayContext, monday_target
from .monday_research import (
    block_comparison,
    direction_table,
    fit_monday_research,
    pattern_predictions,
    prior_probabilities,
)
from .path_features import (
    SessionProfiles,
    context_indices,
    feature_names,
    key,
    market_grid,
    origin_vector,
    prepare_paths,
    scoped_profile,
)
from .path_models import (
    VOCABULARIES,
    PathNetwork,
    direction_probabilities,
    flatten_rows,
    movement_tokens,
    predict_rows,
    selection_score,
    train_path_boosted,
    train_path_network,
)
from .pipeline import configure_runtime, write_json
from .quantization import FeatureQuantizer
from .scaling import FeatureScaler
from .trend import make_trend_features
from .weekly_context import WeeklyContext, weekly_names


def phases(timing, opening_updates):
    phase = np.where(timing[..., 1] == 1, 1, np.where(timing[..., 2] == 1, 2, 0))
    return phase + np.asarray(opening_updates)[:, None] * 3


def categorical_frequencies(targets):
    return [
        (
            (np.bincount(targets[:, head], minlength=len(vocabulary)) + 1)
            / (len(targets) + len(vocabulary))
        ).tolist()
        for head, vocabulary in enumerate(VOCABULARIES)
    ]


def fit_baseline(targets, valid, timing, opening_updates, recent_steps):
    phase = phases(timing, opening_updates)
    result = {}
    for h in range(targets.shape[1]):
        all_values = targets[valid[:, h], h]
        if len(all_values) < 32:
            raise ValueError("Too few categorical baseline outcomes at a requested horizon.")
        for group in range(6):
            mask = valid[:, h] & (phase[:, h] == group)
            values = targets[mask, h]
            source = "clock prior"
            if len(values) < 32:
                values, source = all_values, "horizon prior: insufficient clock samples"
            prefix = f"{h + 1}:{group}"
            result[prefix] = {
                "probabilities": categorical_frequencies(values),
                "samples": len(values),
                "source": source,
            }
            for state in range(7):
                selected = mask & (recent_steps[:, 0] == state)
                if selected.sum() >= 64:
                    result[f"{prefix}:{state}"] = {
                        "probabilities": categorical_frequencies(targets[selected, h]),
                        "samples": int(selected.sum()),
                        "source": "one-step transition",
                    }
                for previous in range(7):
                    pair = selected & (recent_steps[:, 1] == previous)
                    if pair.sum() >= 64:
                        result[f"{prefix}:{state}:{previous}"] = {
                            "probabilities": categorical_frequencies(targets[pair, h]),
                            "samples": int(pair.sum()),
                            "source": "two-step transition",
                        }
            clock = timing[:, h, 6] + 5 * timing[:, h, 3] + 35 * timing[:, h, 4]
            for slot in np.unique(clock[mask]):
                slot_mask = mask & (clock == slot)
                if slot_mask.sum() < 32:
                    continue
                slot_prefix = f"{prefix}:clock{slot}"
                result[slot_prefix] = {
                    "probabilities": categorical_frequencies(targets[slot_mask, h]),
                    "samples": int(slot_mask.sum()),
                    "source": "weekday/session-slot/duration prior",
                }
                for state in range(7):
                    selected = slot_mask & (recent_steps[:, 0] == state)
                    if selected.sum() >= 64:
                        result[f"{slot_prefix}:{state}"] = {
                            "probabilities": categorical_frequencies(targets[selected, h]),
                            "samples": int(selected.sum()),
                            "source": "clock-conditioned one-step transition",
                        }
                    for previous in range(7):
                        pair = selected & (recent_steps[:, 1] == previous)
                        if pair.sum() >= 64:
                            result[f"{slot_prefix}:{state}:{previous}"] = {
                                "probabilities": categorical_frequencies(targets[pair, h]),
                                "samples": int(pair.sum()),
                                "source": "clock-conditioned two-step transition",
                            }
    return result


def baseline_predictions(baseline, timing, opening_updates, recent_steps):
    phase = phases(timing, opening_updates)
    output = [np.zeros((*phase.shape, len(vocabulary))) for vocabulary in VOCABULARIES]
    for row in range(len(phase)):
        state, previous = recent_steps[row]
        for h in range(phase.shape[1]):
            prefix = f"{h + 1}:{phase[row, h]}"
            clock = timing[row, h, 6] + 5 * timing[row, h, 3] + 35 * timing[row, h, 4]
            clock_prefix = f"{prefix}:clock{clock}"
            entry = baseline.get(
                f"{prefix}:{state}:{previous}", baseline.get(f"{prefix}:{state}", baseline[prefix])
            )
            for candidate in (
                clock_prefix,
                f"{clock_prefix}:{state}",
                f"{clock_prefix}:{state}:{previous}",
            ):
                if candidate in baseline:
                    entry = baseline[candidate]
            for head in range(3):
                output[head][row, h] = entry["probabilities"][head]
    return output


def persistence_predictions(current, horizon):
    result = []
    for head, vocabulary in enumerate(VOCABULARIES):
        probabilities = np.full((len(current), horizon, len(vocabulary)), 0.1 / len(vocabulary))
        probabilities[np.arange(len(current)), :, current[:, head]] += 0.9
        result.append(probabilities)
    return result


def model_predictions(model, states, timing, valid):
    probabilities = predict_rows(model, flatten_rows(states, timing, valid))
    output = [np.zeros((*valid.shape, len(vocabulary))) for vocabulary in VOCABULARIES]
    for destination, values in zip(output, probabilities):
        destination[valid] = values
    return output


def temper(probabilities, temperature):
    logits = np.log(probabilities.clip(1e-10)) / temperature
    logits -= logits.max(axis=-1, keepdims=True)
    values = np.exp(logits)
    return values / values.sum(axis=-1, keepdims=True)


def fit_calibration(targets, valid, probabilities):
    result = []
    grid = np.geomspace(0.5, 4, 25)
    for h in range(targets.shape[1]):
        mask = valid[:, h]
        truth = targets[mask, h]
        if len(truth) < 24:
            raise ValueError("Too few categorical calibration outcomes for a requested horizon.")
        temperatures = []
        status = []
        for head in range(3):
            labels = truth[:, head]
            fitted = len(np.unique(labels)) > 1
            losses = [
                -np.log(
                    temper(probabilities[head][mask, h], temperature)[
                        np.arange(len(labels)), labels
                    ]
                ).mean()
                for temperature in grid
            ]
            temperatures.append(float(grid[np.argmin(losses)]) if fitted else 1.0)
            status.append("fitted" if fitted else "not fitted: one observed class")
        result.append({"samples": len(truth), "temperatures": temperatures, "status": status})
    return result


def calibrated(probabilities, calibration):
    output = [values.copy() for values in probabilities]
    for h, entry in enumerate(calibration):
        for head in range(3):
            output[head][:, h] = temper(output[head][:, h], entry["temperatures"][head])
    return output


def metrics(actual, probabilities, direction_first=False):
    if not len(actual):
        return {"samples": 0, "reason": "No categorical forecasts in this group."}
    tokens = movement_tokens(probabilities[0], direction_first)
    truth = actual[:, 0]
    direction = np.sign(tokens - 3)
    actual_direction = np.sign(truth - 3)
    directional_probabilities = direction_probabilities(probabilities[0])
    confidence = directional_probabilities[np.arange(len(tokens)), direction + 1]
    chosen = (confidence >= 0.6) & (direction != 0)
    result = {
        "samples": len(actual),
        "step_accuracy": float((tokens == truth).mean()),
        "balanced_step_accuracy": float(
            np.mean([(tokens[truth == label] == label).mean() for label in np.unique(truth)])
        ),
        "direction_accuracy": float((direction == actual_direction).mean()),
        "balanced_direction_accuracy": float(
            np.mean(
                [
                    (direction[actual_direction == label] == label).mean()
                    for label in np.unique(actual_direction)
                ]
            )
        ),
        "direction_brier": float(
            np.square(directional_probabilities - np.eye(3)[actual_direction + 1])
            .sum(axis=1)
            .mean()
        ),
        "step_log_loss": float(
            -np.log(probabilities[0][np.arange(len(truth)), truth].clip(1e-10)).mean()
        ),
        "actual_step_fractions": dict(
            zip(VOCABULARIES[0], (np.bincount(truth, minlength=7) / len(truth)).tolist())
        ),
        "predicted_step_fractions": dict(
            zip(VOCABULARIES[0], (np.bincount(tokens, minlength=7) / len(tokens)).tolist())
        ),
        "high_confidence_direction": {
            "threshold": 0.6,
            "coverage": float(chosen.mean()),
            "samples": int(chosen.sum()),
            "accuracy": float((direction[chosen] == actual_direction[chosen]).mean())
            if chosen.any()
            else None,
        },
    }
    for head, name in ((1, "color"), (2, "spread")):
        result[f"{name}_accuracy"] = float(
            (probabilities[head].argmax(axis=1) == actual[:, head]).mean()
        )
    return result


def evaluate(data, index, probabilities):
    direction_first = "monday_lag_1_step_state" in data.names

    def measure(actual, values):
        return metrics(actual, values, direction_first)

    targets, valid = data.targets[index], data.valid[index]
    result = {"horizons": {}, "next_bar_by_clock": {}}
    for h in range(targets.shape[1]):
        mask = valid[:, h]
        result["horizons"][str(h + 1)] = measure(
            targets[mask, h], [p[mask, h] for p in probabilities]
        )
    timing = data.timing[index]
    result["next_bar_by_weekday"] = {}
    for weekday, name in enumerate(("Monday", "Tuesday", "Wednesday", "Thursday", "Friday")):
        mask = timing[:, 0, 6] == weekday
        result["next_bar_by_weekday"][name] = measure(
            targets[mask, 0], [p[mask, 0] for p in probabilities]
        )
    week_flag = "calendar_week_source_closing_bar_known"
    if week_flag in data.names:
        mask = data.features[index, data.names.index(week_flag)] == 1
        result["next_week_first_bar"] = measure(
            targets[mask, 0], [p[mask, 0] for p in probabilities]
        )
    updates = data.records.iloc[index]["opening_update"].to_numpy(dtype=bool)
    opening, closing = timing[:, 0, 1] == 1, timing[:, 0, 2] == 1
    for name, mask in (
        ("opening_planned", opening & ~updates),
        ("opening_actual_price_known", opening & updates),
        ("closing", closing & ~opening),
        ("interior", ~opening & ~closing),
    ):
        result["next_bar_by_clock"][name] = measure(
            targets[mask, 0], [p[mask, 0] for p in probabilities]
        )
    if timing[:, 0, 4].any():
        result["next_bar_by_slot"] = {}
        for slot in range(7):
            for duration in (1, 2):
                mask = (timing[:, 0, 3] == slot) & (timing[:, 0, 4] == duration)
                if mask.any():
                    result["next_bar_by_slot"][f"bar_{slot + 1}_{duration * 30}m"] = measure(
                        targets[mask, 0], [p[mask, 0] for p in probabilities]
                    )
    return result


def score(data, index, probabilities, baseline):
    valid = data.valid[index]
    return selection_score(
        data.targets[index][valid],
        [p[valid] for p in probabilities],
        data.timing[index][..., 0][valid],
        [p[valid] for p in baseline],
        valid.shape[1],
    )


def train_paths(
    paths,
    frequency,
    output,
    lookback=149,
    nn_epochs=60,
    nn_widths=(32, 64),
    tree_iterations=(50, 100),
    progress=False,
    seed=42,
    target_scope="all",
):
    if frequency not in ("daily", "hourly") or nn_epochs < 1 or not nn_widths or min(nn_widths) < 1:
        raise ValueError("Invalid categorical model frequency, epochs or widths.")
    if not tree_iterations or min(tree_iterations) < 1:
        raise ValueError("Tree iteration counts must be positive.")
    if output.exists() and any(output.iterdir()):
        raise ValueError("Use a new empty output directory for the categorical experiment.")
    configure_runtime(seed)
    torch.set_num_threads(min(2, torch.get_num_threads()))
    started = time.monotonic()
    data = prepare_paths(
        [paths] if isinstance(paths, Path) else paths, frequency, lookback, target_scope
    )
    training, validation, calibration, testing = [
        data.splits[name] for name in ("train", "validation", "calibration", "test")
    ]
    horizon = data.valid.shape[1]
    scaler = FeatureScaler.fit(data.features[training], data.names)
    quantizer = FeatureQuantizer.fit(scaler.transform(data.features[training]), data.names, 6)
    states = quantizer.transform(scaler.transform(data.features)).astype(np.int16)
    pattern, research, prior = None, None, None
    if target_scope == "monday":
        pattern, research = fit_monday_research(data, states)
        research["conditional_direction_table"] = direction_table(pattern)
        prior = prior_probabilities(data.targets[training, 0])

    def monday_outputs(index):
        return {
            "prior": [
                np.broadcast_to(values, (len(index), 1, len(values))).copy() for values in prior
            ],
            "pattern": pattern_predictions(pattern, states[index]),
        }

    current = states[
        :, [data.names.index(name) for name in ("step_state", "body_direction", "spread_bucket")]
    ]
    recent = states[:, [data.names.index(name) for name in ("step_state", "recent_1_step_state")]]
    baseline = fit_baseline(
        data.targets[training],
        data.valid[training],
        data.timing[training],
        data.records.iloc[training]["opening_update"].to_numpy(),
        recent[training],
    )
    baseline_outputs = {
        name: baseline_predictions(
            baseline,
            data.timing[index],
            data.records.iloc[index]["opening_update"].to_numpy(),
            recent[index],
        )
        for name, index in data.splits.items()
    }
    output.mkdir(parents=True, exist_ok=True)
    models, best, trials, validation_outputs = {}, {}, [], {}
    contexts = (
        ((1,) if frequency == "daily" else (0, 5))
        if target_scope == "monday"
        else (0, 1)
        if frequency == "daily"
        else (0, 5, 22)
    )
    configurations = [
        (context, weekly, memory)
        for context in contexts
        for weekly, memory in (
            ((False, False), (True, False), (True, True))
            if target_scope == "monday"
            else ((False, True), (True, True))
        )
    ]
    for backend, parameters in (("nn", nn_widths), ("boosted", tree_iterations)):
        best_score = float("inf")
        for context, weekly, memory in configurations:
            columns = context_indices(data.names, frequency, context, weekly, memory)
            train_rows = flatten_rows(
                states[training][:, columns], data.timing[training], data.valid[training]
            )
            val_rows = flatten_rows(
                states[validation][:, columns], data.timing[validation], data.valid[validation]
            )
            for parameter in parameters:
                configure_runtime(seed)
                torch.set_num_threads(min(2, torch.get_num_threads()))

                def update(
                    epoch=None,
                    backend=backend,
                    context=context,
                    parameter=parameter,
                    weekly=weekly,
                    memory=memory,
                ):
                    value = {
                        "status": "training",
                        "backend": backend,
                        "context": context,
                        "weekly_context": weekly,
                        "monday_history": memory,
                        "parameter": parameter,
                        "elapsed_seconds": round(time.monotonic() - started, 1),
                    }
                    if epoch:
                        value.update(epoch)
                    write_json(output / "progress.json", value)
                    if progress and (epoch is None or epoch["epoch"] % 10 == 0):
                        print(json.dumps(value), file=sys.stderr, flush=True)

                update()
                arguments = (
                    train_rows,
                    data.targets[training][data.valid[training]],
                    val_rows,
                    data.targets[validation][data.valid[validation]],
                    [p[data.valid[validation]] for p in baseline_outputs["validation"]],
                    len(columns),
                    horizon,
                    parameter,
                )
                if backend == "nn":
                    model, details = train_path_network(*arguments, nn_epochs, update)
                else:
                    model, details = train_path_boosted(*arguments, seed)
                details = {
                    **details,
                    "context": context,
                    "weekly_context": weekly,
                    "monday_history": memory,
                    "feature_count": len(columns),
                    "backend": backend,
                }
                trials.append(details)
                if details["validation_score"] < best_score:
                    best_score, models[backend], best[backend] = (
                        details["validation_score"],
                        model,
                        details,
                    )
        columns = context_indices(
            data.names,
            frequency,
            best[backend]["context"],
            best[backend]["weekly_context"],
            best[backend]["monday_history"],
        )
        validation_outputs[backend] = model_predictions(
            models[backend],
            states[validation][:, columns],
            data.timing[validation],
            data.valid[validation],
        )
    validation_outputs["baseline"] = baseline_outputs["validation"]
    validation_outputs["persistence"] = persistence_predictions(current[validation], horizon)
    validation_outputs["ensemble"] = [
        (a + b) / 2 for a, b in zip(validation_outputs["nn"], validation_outputs["boosted"])
    ]
    if target_scope == "monday":
        validation_outputs.update(monday_outputs(validation))
    validation_scores = {
        name: score(data, validation, values, baseline_outputs["validation"])
        for name, values in validation_outputs.items()
    }
    winner = min(validation_scores, key=validation_scores.get)
    raw_outputs = {}
    for split, index in (("calibration", calibration), ("test", testing)):
        raw_outputs[split] = {
            "baseline": baseline_outputs[split],
            "persistence": persistence_predictions(current[index], horizon),
        }
        for backend, model in models.items():
            columns = context_indices(
                data.names,
                frequency,
                best[backend]["context"],
                best[backend]["weekly_context"],
                best[backend]["monday_history"],
            )
            raw_outputs[split][backend] = model_predictions(
                model, states[index][:, columns], data.timing[index], data.valid[index]
            )
        raw_outputs[split]["ensemble"] = [
            (a + b) / 2 for a, b in zip(raw_outputs[split]["nn"], raw_outputs[split]["boosted"])
        ]
        if target_scope == "monday":
            raw_outputs[split].update(monday_outputs(index))
    calibrations, outputs, test_results = {}, {}, {}
    for backend, values in raw_outputs["calibration"].items():
        calibrations[backend] = fit_calibration(
            data.targets[calibration], data.valid[calibration], values
        )
        outputs[backend] = calibrated(raw_outputs["test"][backend], calibrations[backend])
        test_results[backend] = evaluate(data, testing, outputs[backend])
    test_records = data.records.iloc[testing].reset_index(drop=True)
    per_instrument = {}
    for instrument in sorted(test_records["instrument"].unique()):
        mask = test_records["instrument"].to_numpy() == instrument
        per_instrument[instrument] = {
            name: evaluate(data, testing[mask], [p[mask] for p in values])
            for name, values in outputs.items()
        }
    split_details = {}
    for name, index in data.splits.items():
        table = data.records.iloc[index]
        split_details[name] = {
            "origins": len(index),
            "first_forecast": str(table["timestamp"].min()),
            "last_forecast": str(table["timestamp"].max()),
            "last_target": str(table["last_target"].max()),
        }
    metadata = {
        "path_format_version": 4 if target_scope == "monday" else 3,
        "task": "monday-symbol" if target_scope == "monday" else "rolling-symbol-path",
        "target_scope": target_scope,
        "movement_decoding": (
            "direction_then_rung" if target_scope == "monday" else "maximum_rung_probability"
        ),
        "frequency": frequency,
        "lookback": lookback,
        "horizon": horizon,
        "ladder": LADDER_SPEC,
        "vocabularies": VOCABULARIES,
        "feature_names": data.names,
        "feature_scaler": scaler.metadata(),
        "quantizer": quantizer.metadata(),
        "models": {
            name: {k: v for k, v in details.items() if k != "history"}
            for name, details in best.items()
        },
        "selected_backend": winner,
        "calibration": calibrations,
        "baseline": baseline,
        "seed": seed,
        "sklearn_version": sklearn.__version__,
        "time_feature_names": TIME_FEATURE_NAMES,
        "daily_atr_policy": "14_complete_observed_sessions",
        **(
            {"monday_pattern": pattern, "monday_prior": [values.tolist() for values in prior]}
            if target_scope == "monday"
            else {}
        ),
    }
    report = {
        "frequency": frequency,
        "target_scope": target_scope,
        "movement_decoding": metadata["movement_decoding"],
        "lookback": lookback,
        "horizon": horizon,
        "ladder": LADDER_SPEC,
        "splits": split_details,
        "excluded_examples": data.excluded,
        "models": metadata["models"],
        "trials": trials,
        "validation_scores": validation_scores,
        "selected_backend": winner,
        "test": test_results,
        "per_instrument": per_instrument,
        "limitations": [
            "Previously inspected historical periods are not a fresh holdout; no profitability claim.",
            "Targets are next observed candle states, encoded by exactly the same causal ladder as inputs.",
            "Every future token describes that bar's change from its preceding actual close, not cumulative change from the forecast origin.",
            "Rung size is half the preceding bar's 14-bar ATR; outer states include larger moves.",
            "Hourly forecasts end at the first target session's close; new actual bars refresh the path.",
            "Opening updates use actual opening price and completed history, never opening-bar HLC.",
            "Confidence is calibrated on a separate chronological segment; it is not a guarantee.",
            "Retraining uses only fully matured future labels.",
        ],
    }
    if target_scope == "monday":
        dates = pd.to_datetime(test_records["target_timestamp"], utc=True).dt.strftime("%Y-%m-%d")
        research["paired_test_vs_monday_prior"] = {
            name: block_comparison(
                data.targets[testing, 0],
                [p[:, 0] for p in values],
                [p[:, 0] for p in outputs["prior"]],
                dates.to_numpy(),
                seed,
            )
            for name, values in outputs.items()
            if name != "prior"
        }
        research["distinct_mondays_by_split"] = {
            name: int(
                pd.to_datetime(data.records.iloc[index]["target_timestamp"], utc=True)
                .dt.normalize()
                .nunique()
            )
            for name, index in data.splits.items()
        }
        report["monday_research"] = research
        report["limitations"] += [
            "Monday daily and Monday 09:30-10:30 ET forecasts are made before the session opens.",
            "Known Monday openings are deliberately excluded; overnight gaps are not supplied.",
            "Monday holiday closures produce no Monday prediction, not a relabeled Tuesday.",
            "These are single-bar specialists, not 15-day or remaining-session paths.",
            "Four preceding actual Monday bars supplement the 149-bar aggregate lookback when selected.",
            "Four-week block intervals are approximate historical robustness checks, not proof of a tradable edge.",
        ]
    torch.save(models["nn"].state_dict(), output / "nn.pt")
    with (output / "boosted.pkl").open("wb") as stream:
        pickle.dump(models["boosted"], stream)
    write_json(output / "metadata.json", metadata)
    write_json(output / "report.json", report)
    recorded = test_records.copy()
    columns = {}
    for h in range(horizon):
        columns[f"valid_{h + 1}"] = data.valid[testing, h]
        columns[f"actual_{h + 1}"] = data.targets[testing, h, 0] - 3
        columns[f"actual_color_{h + 1}"] = data.targets[testing, h, 1]
        columns[f"actual_spread_{h + 1}"] = data.targets[testing, h, 2]
        columns[f"target_slot_{h + 1}"] = data.timing[testing, h, 3]
        columns[f"target_half_hours_{h + 1}"] = data.timing[testing, h, 4]
        for backend, values in outputs.items():
            columns[f"{backend}_movement_{h + 1}"] = (
                movement_tokens(values[0][:, h], target_scope == "monday") - 3
            )
            for head, name in enumerate(("movement", "color", "spread")):
                for category in range(len(VOCABULARIES[head])):
                    columns[f"{backend}_{name}_p{category}_{h + 1}"] = values[head][:, h, category]
    recorded = pd.concat([recorded, pd.DataFrame(columns)], axis=1)
    recorded.to_csv(output / "test_predictions.csv", index=False)
    write_json(output / "progress.json", {"status": "completed", "selected_backend": winner})
    return report


def predict_path(csv, run, backend="best", opening_price=None):
    metadata = json.loads((run / "metadata.json").read_text(encoding="utf-8"))
    frequency = metadata["frequency"]
    calendar_context = metadata.get("path_format_version") in (3, 4)
    target_scope = metadata.get("target_scope", "all")
    if (
        metadata.get("path_format_version") not in (2, 3, 4)
        or target_scope not in ("all", "monday")
        or (metadata.get("path_format_version") == 4 and target_scope != "monday")
        or (
            target_scope == "monday"
            and (
                metadata.get("path_format_version") != 4
                or metadata.get("horizon") != 1
                or metadata.get("movement_decoding") != "direction_then_rung"
            )
        )
        or metadata["feature_names"] != feature_names(frequency, calendar_context, target_scope)
        or metadata["ladder"] != LADDER_SPEC
    ):
        raise ValueError("Unsupported categorical forecast schema.")
    backend = metadata["selected_backend"] if backend == "best" else backend
    allowed = ("nn", "boosted", "baseline", "ensemble", "persistence")
    if target_scope == "monday":
        allowed += ("prior", "pattern")
    if backend not in allowed:
        raise ValueError("Unknown categorical forecast backend.")
    if target_scope == "monday" and opening_price is not None:
        raise ValueError(
            "Monday specialists are pre-open forecasts; actual opening prices are excluded."
        )
    if opening_price is not None and (
        frequency != "hourly" or not np.isfinite(opening_price) or opening_price <= 0
    ):
        raise ValueError("Opening updates require a positive actual hourly-session opening price.")
    configure_runtime(metadata["seed"])
    torch.set_num_threads(min(2, torch.get_num_threads()))
    raw = read_prices(csv, frequency)
    features, aligned = make_trend_features(raw, frequency, include_indicators=True)
    calendar, timing, minutes, ends = market_grid(raw["timestamp"], frequency)
    lookup = {stamp.value: i for i, stamp in enumerate(calendar)}
    stamp = aligned["timestamp"].iloc[-1]
    location = lookup.get(key(stamp, frequency))
    if location is None:
        raise ValueError("Latest supplied bar is outside the configured exchange schedule.")
    if target_scope == "monday" and not monday_target(timing[location + 1], frequency):
        raise ValueError(
            "Monday specialist requires the latest completed session before an open Monday; "
            "it cannot skip intervening bars or relabel a holiday Tuesday as Monday."
        )
    components = ("nn", "boosted") if backend == "ensemble" else (backend,)
    required_days = (
        max(
            (
                metadata["models"][name]["context"]
                for name in components
                if name in metadata["models"]
            ),
            default=0,
        )
        if frequency == "hourly"
        else 0
    )
    required_weekly = any(
        metadata["models"][name].get("weekly_context", False)
        for name in components
        if name in metadata["models"]
    )
    pattern_names = metadata["monday_pattern"]["feature_names"] if backend == "pattern" else []
    required_weekly |= any(name.startswith("calendar_week_") for name in pattern_names)
    required_mondays = any(
        metadata["models"][name].get("monday_history", False)
        for name in components
        if name in metadata["models"]
    ) or any(name.startswith("monday_lag_") for name in pattern_names)
    available_day_atr = metadata.get("daily_atr_policy") == "14_complete_observed_sessions"
    profiles = (
        SessionProfiles(
            raw,
            calendar,
            timing,
            ends,
            available_day_atr=available_day_atr,
            strict_current_prefix=calendar_context,
        )
        if frequency == "hourly"
        else None
    )
    profile = (
        profiles.snapshot(stamp, opening_price, required_days if calendar_context else 22)
        if profiles
        else None
    )
    if profiles and profile is None:
        raise ValueError(
            f"Forecast requires {required_days if calendar_context else 22} complete observed session profiles and daily ATR warmup."
        )
    profile = scoped_profile(profile, target_scope)
    symbols, _known = symbolic_bars(aligned)
    context = None
    if calendar_context:
        weekly = WeeklyContext(raw, frequency, calendar, timing, minutes, ends).snapshot(stamp)
        weekly_available = weekly is not None
        if weekly is None:
            if required_weekly:
                raise ValueError(
                    "Forecast requires complete observed weekly context and ATR warmup."
                )
            weekly = np.zeros(len(weekly_names(frequency)), dtype=np.float32)
        context = np.r_[weekly, timing[location, 6], timing[location, 3]]
        if target_scope == "monday":
            history = MondayContext(raw, frequency).snapshot(stamp)
            monday_available = history is not None
            if history is None:
                if required_mondays:
                    raise ValueError(
                        "Monday forecast requires four preceding observed Monday bars."
                    )
                history = np.zeros(len(MONDAY_NAMES), dtype=np.float32)
            context = np.r_[context, history]
    vector = origin_vector(
        features[-1],
        aligned["close"].to_numpy(),
        float(aligned["atr"].iloc[-1]),
        profile,
        opening_price,
        metadata["lookback"],
        symbols,
        context,
    )[None]
    horizon = metadata["horizon"]
    locations = np.arange(location + 1, location + horizon + 1)
    clock = timing[locations].copy()
    clock[:, 0] = np.arange(1, horizon + 1)
    clock[:, 5] -= timing[location, 5]
    valid = np.ones((1, horizon), dtype=bool)
    if frequency == "hourly":
        valid[0] = timing[locations, 5] == timing[locations[0], 5]
    clock = clock[None]
    scaler = FeatureScaler.restore(metadata["feature_scaler"])
    quantizer = FeatureQuantizer.restore(metadata["quantizer"])
    if scaler.names != metadata["feature_names"] or quantizer.names != scaler.names:
        raise ValueError("Categorical preprocessing and feature schema disagree.")
    states = quantizer.transform(scaler.transform(vector))
    current = states[
        :,
        [
            metadata["feature_names"].index(name)
            for name in ("step_state", "body_direction", "spread_bucket")
        ],
    ]
    recent = states[
        :,
        [
            metadata["feature_names"].index("step_state"),
            metadata["feature_names"].index("recent_1_step_state"),
        ],
    ]

    def individual(name):
        if name == "prior":
            return [np.asarray(p)[None, None] for p in metadata["monday_prior"]]
        if name == "pattern":
            return pattern_predictions(metadata["monday_pattern"], states)
        if name == "baseline":
            return baseline_predictions(
                metadata["baseline"], clock, np.array([opening_price is not None]), recent
            )
        if name == "persistence":
            return persistence_predictions(current, horizon)
        details = metadata["models"][name]
        columns = context_indices(
            metadata["feature_names"],
            frequency,
            details["context"],
            details.get("weekly_context", False),
            details.get("monday_history", True),
        )
        if name == "nn":
            model = PathNetwork(len(columns), horizon, details["width"])
            model.load_state_dict(torch.load(run / "nn.pt", map_location="cpu", weights_only=True))
        else:
            if metadata["sklearn_version"] != sklearn.__version__:
                raise ValueError("Boosted artifact requires its training scikit-learn version.")
            with (run / "boosted.pkl").open("rb") as stream:
                model = pickle.load(stream)
        return model_predictions(model, states[:, columns], clock, valid)

    if backend == "ensemble":
        probabilities = [(a + b) / 2 for a, b in zip(individual("nn"), individual("boosted"))]
    else:
        probabilities = individual(backend)
    probabilities = calibrated(probabilities, metadata["calibration"][backend])
    forecasts = []
    movement = movement_tokens(
        probabilities[0][0], metadata.get("movement_decoding") == "direction_then_rung"
    )
    for h in np.flatnonzero(valid[0]):
        word = [int(p[0, h].argmax()) for p in probabilities]
        word[0] = int(movement[h])
        forecasts.append(
            {
                "step": int(h + 1),
                "target_timestamp": str(calendar[locations[h]]),
                "target_close_timestamp": str(ends[locations[h]]),
                "target_bar_minutes": int(minutes[locations[h]]),
                "opening_bar": bool(clock[0, h, 1]),
                "closing_bar": bool(clock[0, h, 2]),
                "movement": VOCABULARIES[0][word[0]],
                "signed_rungs": word[0] - 3,
                "candle_color": VOCABULARIES[1][word[1]],
                "spread": VOCABULARIES[2][word[2]],
                "confidence": float(probabilities[0][0, h, word[0]]),
                "movement_probabilities": dict(
                    zip(VOCABULARIES[0], probabilities[0][0, h].tolist())
                ),
                "color_probabilities": dict(zip(VOCABULARIES[1], probabilities[1][0, h].tolist())),
                "spread_probabilities": dict(zip(VOCABULARIES[2], probabilities[2][0, h].tolist())),
            }
        )
        if target_scope == "monday":
            directions = direction_probabilities(probabilities[0][:, h])[0]
            forecasts[-1]["direction_probabilities"] = dict(
                zip(("down", "flat", "up"), directions.tolist())
            )
            forecasts[-1]["direction_confidence"] = float(directions[np.sign(word[0] - 3) + 1])
    result = {
        "task": metadata.get("task", "rolling-symbol-path"),
        "frequency": frequency,
        "backend": backend,
        "data_as_of": str(stamp),
        "forecast_time": str(
            calendar[locations[0]] if opening_price is not None else ends[location]
        ),
        "opening_price_observed": opening_price is not None,
        "ladder": LADDER_SPEC,
        "forecasts": forecasts,
    }
    if target_scope == "monday":
        result["target_scope"] = target_scope
    if calendar_context:
        result["input_quality"] = {
            "completed_day_profiles_required": required_days,
            "weekly_context_required": required_weekly,
            "weekly_context_available": weekly_available,
            "daily_atr_policy": metadata.get(
                "daily_atr_policy", "14_consecutive_scheduled_sessions"
            ),
        }
        if profiles:
            latest = (
                int(timing[location, 5]) if timing[location, 2] else int(timing[location, 5]) - 1
            )
            missing = [
                str(calendar[np.flatnonzero(timing[:, 5] == day)[0]].date())
                for day in range(max(0, latest - 35), latest + 1)
                if not profiles.complete.get(day, False)
            ]
            result["input_quality"]["incomplete_sessions_last_36"] = missing
        if target_scope == "monday":
            result["input_quality"]["monday_history_required"] = required_mondays
            result["input_quality"]["monday_history_available"] = monday_available
    return result
