import json
import pickle
import time

import numpy as np
import pandas as pd
import sklearn
import torch

from .candle_states import LADDER_SPEC
from .chart_features import CONFIGURATIONS, WINDOWS, family_columns
from .data import read_prices
from .monday_research import block_comparison, prior_probabilities
from .path_models import (
    VOCABULARIES,
    PathNetwork,
    direction_probabilities,
    movement_tokens,
    selection_score,
    train_path_boosted,
    train_path_network,
)
from .path_pipeline import (
    baseline_predictions,
    calibrated,
    fit_baseline,
    fit_calibration,
    metrics,
    persistence_predictions,
)
from .pipeline import configure_runtime, write_json
from .quantization import FeatureQuantizer
from .scaling import FeatureScaler
from .weekday_data import WEEKDAYS, origin_features, prepare_weekdays
from .weekday_models import fit_analog, gate_columns, predict_entry

FAMILIES = ("candles", "levels", "fast", "strict", "multiscale")
SOURCES = [
    {
        "url": "https://www.nber.org/papers/w7613",
        "finding": "Some stock patterns change conditional return distributions; no universal pattern win-rate ranking.",
    },
    {
        "url": "https://www.newyorkfed.org/research/epr/00v06n2/0007osle.html",
        "finding": "Support/resistance predicts some FX intraday interruptions; effectiveness varies and must not be assumed for equities.",
    },
    {
        "url": "https://ideas.repec.org/a/oup/jfinec/v5yi2p243-265.html",
        "finding": "Head-and-shoulders had conditional excess-return information but limited stand-alone profitability in the studied sample.",
    },
]


def rows(states, timing, columns):
    return np.column_stack([states[:, columns], timing]).astype(np.int16)


def objective(targets, probabilities, baseline):
    return selection_score(targets, probabilities, np.ones(len(targets), dtype=int), baseline, 1)


def train_weekday_charts(paths, frequency, output, epochs=30, seed=42):
    if epochs < 1 or (output.exists() and any(output.iterdir())):
        raise ValueError("Use positive epochs and a new empty chart experiment directory.")
    configure_runtime(seed)
    torch.set_num_threads(2)
    started = time.monotonic()
    data = prepare_weekdays(paths, frequency)
    output.mkdir(parents=True, exist_ok=True)
    scaler = FeatureScaler.fit(data.features[data.splits["train"]], data.names)
    quantizer = FeatureQuantizer.fit(
        scaler.transform(data.features[data.splits["train"]]), data.names
    )
    states = quantizer.transform(scaler.transform(data.features)).astype(np.int16)
    current = states[
        :, [data.names.index(name) for name in ("step_state", "body_direction", "spread_bucket")]
    ]
    recent = states[:, [data.names.index("step_state"), data.names.index("recent_1_step_state")]]
    train = data.splits["train"]
    baseline = fit_baseline(
        data.targets[train, None],
        np.ones((len(train), 1), dtype=bool),
        data.timing[train, None],
        np.zeros(len(train), dtype=bool),
        recent[train],
    )
    clock = [
        p[:, 0]
        for p in baseline_predictions(
            baseline, data.timing[:, None], np.zeros(len(states), dtype=bool), recent
        )
    ]
    entries, trials, shared = {}, [], []
    weekday = data.records.weekday.to_numpy()

    def index(phase, day=None):
        selected = data.splits[phase]
        return selected if day is None else selected[weekday[selected] == day]

    priors = {day: prior_probabilities(data.targets[index("train", day)]) for day in range(5)}

    def prior(day, indices):
        return [np.tile(p, (len(indices), 1)) for p in priors[day]]

    def predict(name, indices, day):
        if name == "prior":
            return prior(day, indices)
        if name == "clock":
            return [p[indices] for p in clock]
        if name == "persistence":
            return [p[:, 0] for p in persistence_predictions(current[indices], 1)]
        entry = entries[name]
        return predict_entry(entry, rows(states[indices], data.timing[indices], entry["columns"]))

    def fit(
        name, family, kind, training, validation, day=None, parameter=50, direction_weight=0.25
    ):
        columns = family_columns(data.names, family)
        training_rows = rows(states[training], data.timing[training], columns)
        validation_rows = rows(states[validation], data.timing[validation], columns)
        base = [p[validation] for p in clock] if day is None else prior(day, validation)
        configure_runtime(seed)
        torch.set_num_threads(2)
        write_json(
            output / "progress.json",
            {
                "status": "training",
                "model": name,
                "elapsed_seconds": round(time.monotonic() - started, 1),
            },
        )
        entry = {"kind": kind, "columns": columns, "feature_count": len(columns), "family": family}
        if kind == "analog":
            dates = data.records.iloc[training].target_timestamp.astype(str).to_numpy()
            entry["object"] = fit_analog(
                states[training][:, columns], data.targets[training], dates, parameter
            )
            details = {"neighbors": parameter}
        else:
            fit_rows, fit_targets, val_rows, val_targets, fitted_base = (
                training_rows,
                data.targets[training],
                validation_rows,
                data.targets[validation],
                base,
            )
            if kind == "gated":
                gates = gate_columns(data.names, columns)
                active_train = (training_rows[:, gates] == 1).any(axis=1)
                active_val = (validation_rows[:, gates] == 1).any(axis=1)
                if active_train.sum() < 128 or active_val.sum() < 24:
                    trials.append(
                        {
                            "name": name,
                            "status": "skipped",
                            "reason": "Insufficient active pattern examples",
                            "train_active": int(active_train.sum()),
                            "validation_active": int(active_val.sum()),
                        }
                    )
                    return None
                entry.update(gate_columns=gates, prior=priors[day])
                fit_rows, fit_targets = (
                    training_rows[active_train],
                    data.targets[training][active_train],
                )
                val_rows, val_targets = (
                    validation_rows[active_val],
                    data.targets[validation][active_val],
                )
                fitted_base = [p[active_val] for p in base]
            arguments = (
                fit_rows,
                fit_targets,
                val_rows,
                val_targets,
                fitted_base,
                len(columns),
                1,
                parameter,
            )
            if kind == "nn":
                model, details = train_path_network(
                    *arguments, epochs, direction_weight=direction_weight
                )
            else:
                model, details = train_path_boosted(*arguments, seed)
            entry["object"] = model
        entries[name] = entry
        probabilities = predict(name, validation, day)
        details = {k: v for k, v in details.items() if k != "history"}
        details.update(
            name=name,
            family=family,
            kind=kind,
            weekday=day,
            validation_score=objective(data.targets[validation], probabilities, base),
        )
        trials.append(details)
        entry["details"] = details
        return name

    # Round one uses the early validation block; round two is scored only on the later block.
    for family in FAMILIES:
        for kind, parameter in (("nn", 16), ("boosted", 50)):
            name = f"shared_{kind}_{family}"
            fit(name, family, kind, index("train"), index("search"), parameter=parameter)
            shared.append(name)
    candidates = {day: [*shared, "prior", "clock", "persistence"] for day in range(5)}
    search_choices = {}
    for day in range(5):
        search = index("search", day)
        family_scores = {
            family: min(
                objective(data.targets[search], predict(name, search, day), prior(day, search))
                for name in shared
                if entries[name]["family"] == family
            )
            for family in FAMILIES
        }
        ranked = sorted(FAMILIES, key=family_scores.get)
        chosen = list(dict.fromkeys(["candles", ranked[0]]))
        search_choices[WEEKDAYS[day]] = {
            "family_scores": family_scores,
            "round_two_families": chosen,
        }
        for family in chosen:
            for kind, parameter in (("nn", 32), ("boosted", 100)):
                name = f"weekday_{day}_{kind}_{family}"
                fit(
                    name,
                    family,
                    kind,
                    index("train", day),
                    index("confirm", day),
                    day,
                    parameter,
                    1.0,
                )
                candidates[day].append(name)
        preferred_shape = next((family for family in ranked if family != "candles"), "fast")
        for kind, parameter in (("gated", 100), ("analog", 64)):
            name = f"weekday_{day}_{kind}_{preferred_shape}"
            result = fit(
                name,
                preferred_shape,
                kind,
                index("train", day),
                index("confirm", day),
                day,
                parameter,
            )
            if result:
                candidates[day].append(result)

    report = {
        "task": "weekday-chart-symbol",
        "frequency": frequency,
        "sources": SOURCES,
        "hypotheses": list(FAMILIES),
        "trials": trials,
        "early_validation_search": search_choices,
        "weekdays": {},
        "excluded": data.excluded,
        "protocol": {
            "rounds": 2,
            "embargo": "Whole calendar week between phases; early/late validation separated.",
            "test": "Final test read only after feature-family search and backend selection.",
            "proper_gate": "Test log-loss block interval strictly positive, balanced direction at least 2 points above baseline, >=60% confident direction accuracy at >=5% coverage.",
            "history": "Previously inspected ten-stock history is not a fresh holdout.",
            "input": "Only completed OHLC; delayed pivots and prior/frozen breakout boundaries.",
        },
        "splits": {
            phase: {
                "rows": len(indices),
                "first_origin": str(data.records.iloc[indices].forecast_time.min()),
                "last_target": str(data.records.iloc[indices].target_close.max()),
                "weeks": int(
                    pd.to_datetime(data.records.iloc[indices].target_timestamp, utc=True)
                    .dt.tz_localize(None)
                    .dt.to_period("W-SUN")
                    .nunique()
                ),
            }
            for phase, indices in data.splits.items()
        },
    }
    metadata = {
        "chart_format_version": 1,
        "task": report["task"],
        "frequency": frequency,
        "lookback": 149,
        "ladder": LADDER_SPEC,
        "vocabularies": VOCABULARIES,
        "feature_names": data.names,
        "scaler": scaler.metadata(),
        "quantizer": quantizer.metadata(),
        "configurations": [vars(config) for config in CONFIGURATIONS],
        "windows": list(WINDOWS),
        "seed": seed,
        "sklearn_version": sklearn.__version__,
        "models": {},
        "weekdays": {},
        "baseline": baseline,
        "priors": {str(day): [p.tolist() for p in value] for day, value in priors.items()},
    }
    selections = {}
    for day in range(5):
        confirmation = index("confirm", day)
        base = prior(day, confirmation)
        scores = {
            name: objective(data.targets[confirmation], predict(name, confirmation, day), base)
            for name in candidates[day]
        }
        selections[day] = (
            scores,
            min(scores, key=scores.get),
            min(("prior", "clock", "persistence"), key=scores.get),
        )
    recorded = []
    for day in range(5):
        scores, winner, baseline_name = selections[day]
        calibration, testing = index("calibration", day), index("test", day)
        outputs, calibrations = {}, {}
        for name in candidates[day]:
            calibration_values = predict(name, calibration, day)
            temperatures = fit_calibration(
                data.targets[calibration, None],
                np.ones((len(calibration), 1), dtype=bool),
                [p[:, None] for p in calibration_values],
            )
            calibrations[name] = temperatures
            outputs[name] = [
                p[:, 0]
                for p in calibrated([p[:, None] for p in predict(name, testing, day)], temperatures)
            ]
        actual = data.targets[testing]
        results = {name: metrics(actual, p, True) for name, p in outputs.items()}
        dates = (
            pd.to_datetime(data.records.iloc[testing].target_timestamp, utc=True)
            .dt.strftime("%Y-%m-%d")
            .to_numpy()
        )
        uncertainty = block_comparison(actual, outputs[winner], outputs[baseline_name], dates, seed)
        uncertainty["distinct_target_dates"] = uncertainty.pop("mondays")
        for field in ("method", "weighting", "reason"):
            if field in uncertainty:
                uncertainty[field] = (
                    uncertainty[field]
                    .replace("Mondays", "same-weekday targets")
                    .replace("Monday", "target date")
                )
        confidence = results[winner]["high_confidence_direction"]
        proper = (
            winner not in ("prior", "clock", "persistence")
            and uncertainty.get("gains", {})
            .get("step_log_loss_gain", {})
            .get("interval_95", [0])[0]
            > 0
            and results[winner]["balanced_direction_accuracy"]
            >= results[baseline_name]["balanced_direction_accuracy"] + 0.02
            and confidence["coverage"] >= 0.05
            and (confidence["accuracy"] or 0) >= 0.6
        )
        report["weekdays"][WEEKDAYS[day]] = {
            "selected": winner,
            "selected_baseline": baseline_name,
            "confirmation_scores": scores,
            "test": results,
            "selected_vs_baseline": uncertainty,
            "proper_gate_passed": bool(proper),
            "distinct_test_dates": len(np.unique(dates)),
            "per_instrument": {
                instrument: metrics(actual[mask], [p[mask] for p in outputs[winner]], True)
                for instrument in data.records.iloc[testing].instrument.unique()
                for mask in [data.records.iloc[testing].instrument.to_numpy() == instrument]
            },
        }
        metadata["weekdays"][str(day)] = {
            "name": WEEKDAYS[day],
            "selected": winner,
            "calibration": calibrations[winner],
            "candidate_calibrations": calibrations,
            "proper_gate_passed": bool(proper),
        }
        table = data.records.iloc[testing].reset_index(drop=True).copy()
        table["actual_movement"] = actual[:, 0] - 3
        table["actual_color"], table["actual_spread"] = actual[:, 1], actual[:, 2]
        prediction_columns = {}
        for name, probabilities in outputs.items():
            prediction_columns[f"{name}_movement"] = movement_tokens(probabilities[0], True) - 3
            for head, label in enumerate(("movement", "color", "spread")):
                for category in range(len(VOCABULARIES[head])):
                    prediction_columns[f"{name}_{label}_p{category}"] = probabilities[head][
                        :, category
                    ]
        recorded.append(pd.concat([table, pd.DataFrame(prediction_columns)], axis=1))
    for name, entry in entries.items():
        details = {
            key: value
            for key, value in entry.items()
            if key not in ("object", "columns", "gate_columns", "prior")
        }
        details["columns"] = entry["columns"].tolist()
        if entry["kind"] == "nn":
            details["file"] = f"{name}.pt"
            torch.save(entry["object"].state_dict(), output / details["file"])
        else:
            details["file"] = f"{name}.pkl"
            with (output / details["file"]).open("wb") as stream:
                pickle.dump(entry, stream)
        metadata["models"][name] = details
    pd.concat(recorded, ignore_index=True).to_csv(output / "test_predictions.csv", index=False)
    write_json(output / "metadata.json", metadata)
    write_json(output / "report.json", report)
    write_json(
        output / "progress.json",
        {"status": "completed", "elapsed_seconds": round(time.monotonic() - started, 1)},
    )
    return report


def predict_weekday_chart(csv, run, weekday=None):
    metadata = json.loads((run / "metadata.json").read_text())
    if (
        metadata.get("chart_format_version") != 1
        or metadata.get("ladder") != LADDER_SPEC
        or metadata.get("configurations") != [vars(config) for config in CONFIGURATIONS]
        or metadata.get("windows") != list(WINDOWS)
    ):
        raise ValueError("Unsupported weekday chart artifact.")
    configure_runtime(metadata["seed"])
    torch.set_num_threads(2)
    raw = read_prices(csv, metadata["frequency"])
    vector, names, timing, target, closed, minutes, origin_close = origin_features(
        raw, metadata["frequency"], metadata["lookback"]
    )
    if names != metadata["feature_names"]:
        raise ValueError("Chart input schema differs from training.")
    day = int(timing[6])
    if weekday is not None and day != weekday:
        raise ValueError(
            "Requested weekday is not the next scheduled target; no intervening bars are skipped."
        )
    selection = metadata["weekdays"][str(day)]
    name = selection["selected"]
    scaler, quantizer = (
        FeatureScaler.restore(metadata["scaler"]),
        FeatureQuantizer.restore(metadata["quantizer"]),
    )
    states = quantizer.transform(scaler.transform(vector[None]))
    if name == "prior":
        probabilities = [np.asarray(p)[None] for p in metadata["priors"][str(day)]]
    elif name == "clock":
        recent = states[:, [names.index("step_state"), names.index("recent_1_step_state")]]
        probabilities = [
            p[:, 0]
            for p in baseline_predictions(
                metadata["baseline"], timing[None, None], np.zeros(1, dtype=bool), recent
            )
        ]
    elif name == "persistence":
        current = states[
            :, [names.index(n) for n in ("step_state", "body_direction", "spread_bucket")]
        ]
        probabilities = [p[:, 0] for p in persistence_predictions(current, 1)]
    else:
        details = metadata["models"][name]
        if details["kind"] == "nn":
            model = PathNetwork(details["feature_count"], 1, details["details"]["width"])
            model.load_state_dict(
                torch.load(run / details["file"], map_location="cpu", weights_only=True)
            )
            entry = {**details, "object": model}
        else:
            if metadata["sklearn_version"] != sklearn.__version__:
                raise ValueError("Chart artifact requires its training scikit-learn version.")
            with (run / details["file"]).open("rb") as stream:
                entry = pickle.load(stream)
        probabilities = predict_entry(
            entry, rows(states, timing[None], np.asarray(details["columns"]))
        )
    probabilities = [
        p[:, 0] for p in calibrated([p[:, None] for p in probabilities], selection["calibration"])
    ]
    token = int(movement_tokens(probabilities[0], True)[0])
    direction = direction_probabilities(probabilities[0])[0]
    return {
        "task": metadata["task"],
        "weekday": WEEKDAYS[day],
        "frequency": metadata["frequency"],
        "selected_model": name,
        "data_as_of": str(raw.timestamp.iloc[-1]),
        "forecast_time": str(origin_close),
        "target_timestamp": str(target),
        "target_close_timestamp": str(closed),
        "target_bar_minutes": minutes,
        "movement": VOCABULARIES[0][token],
        "signed_rungs": token - 3,
        "candle_color": VOCABULARIES[1][int(probabilities[1][0].argmax())],
        "spread": VOCABULARIES[2][int(probabilities[2][0].argmax())],
        "movement_probabilities": dict(zip(VOCABULARIES[0], probabilities[0][0].tolist())),
        "color_probabilities": dict(zip(VOCABULARIES[1], probabilities[1][0].tolist())),
        "spread_probabilities": dict(zip(VOCABULARIES[2], probabilities[2][0].tolist())),
        "direction_probabilities": dict(zip(("down", "flat", "up"), direction.tolist())),
        "proper_gate_passed": selection["proper_gate_passed"],
        "ladder": LADDER_SPEC,
    }
