import numpy as np
import pandas as pd

from .path_models import VOCABULARIES, direction_probabilities, movement_tokens
from .quantization import FeatureQuantizer
from .scaling import FeatureScaler


def prior_probabilities(targets):
    return [
        (np.bincount(targets[:, head], minlength=len(words)) + 1) / (len(targets) + len(words))
        for head, words in enumerate(VOCABULARIES)
    ]


def pattern_keys(states, columns):
    return [":".join(str(int(value)) for value in row) for row in states[:, columns]]


def fit_pattern(states, targets, dates, columns):
    prior = prior_probabilities(targets)
    keys = np.asarray(pattern_keys(states, columns))
    cells = {}
    for key in np.unique(keys) if columns else []:
        mask = keys == key
        weeks = len(np.unique(dates[mask]))
        if mask.sum() < 24 or weeks < 4:
            continue
        cells[key] = {
            "samples": int(mask.sum()),
            "mondays": weeks,
            "probabilities": [
                (
                    (np.bincount(targets[mask, head], minlength=len(words)) + 32 * prior[head])
                    / (mask.sum() + 32)
                ).tolist()
                for head, words in enumerate(VOCABULARIES)
            ],
        }
    return {
        "columns": list(columns),
        "prior": [values.tolist() for values in prior],
        "cells": cells,
        "shrinkage": 32,
        "minimum_cell_samples": 24,
        "minimum_cell_mondays": 4,
    }


def pattern_predictions(pattern, states):
    keys = pattern_keys(states, pattern["columns"])
    return [
        np.asarray(
            [
                pattern["cells"].get(key, {}).get("probabilities", pattern["prior"])[head]
                for key in keys
            ]
        )[:, None, :]
        for head in range(3)
    ]


def movement_loss(targets, probabilities):
    return -np.log(probabilities[np.arange(len(targets)), targets[:, 0]].clip(1e-10))


def candidate_patterns(names):
    candidates = [
        [i]
        for i, name in enumerate(names)
        if (
            name.startswith("calendar_week_")
            and not name.startswith("calendar_week_current_")
            and not name.endswith("_known")
        )
        or (name.startswith("monday_lag_") and not name.endswith("_age_weeks"))
    ]
    pairs = [
        ("calendar_week_previous_return_atr", "calendar_week_closing_day_body_direction"),
        ("calendar_week_previous_close_zone_bucket", "calendar_week_closing_day_step_state"),
        ("monday_lag_1_step_state", "calendar_week_closing_day_step_state"),
        ("calendar_week_preceding_closing_bar_step_state", "calendar_week_closing_bar_step_state"),
    ]
    candidates.extend(
        [[names.index(a), names.index(b)] for a, b in pairs if a in names and b in names]
    )
    return candidates


def fit_monday_research(data, states):
    training = data.splits["train"]
    dates = pd.to_datetime(data.records["target_timestamp"], utc=True).dt.strftime("%Y-%m-%d")
    dates = dates.to_numpy()
    weeks = np.unique(dates[training])
    if len(weeks) < 20:
        raise ValueError("Monday pattern discovery needs at least 20 distinct training Mondays.")
    candidates = candidate_patterns(data.names)
    fold_results = [[] for _ in candidates]
    folds = []
    for fraction in (0.4, 0.6, 0.8):
        boundary = int(len(weeks) * fraction)
        end = min(len(weeks), int(len(weeks) * (fraction + 0.2) + 1e-8))
        before = training[np.isin(dates[training], weeks[:boundary])]
        after = training[np.isin(dates[training], weeks[boundary:end])]
        scaler = FeatureScaler.fit(data.features[before], data.names)
        quantizer = FeatureQuantizer.fit(scaler.transform(data.features[before]), data.names)
        earlier = quantizer.transform(scaler.transform(data.features[before]))
        later = quantizer.transform(scaler.transform(data.features[after]))
        prior = prior_probabilities(data.targets[before, 0])[0]
        baseline_loss = -np.log(prior[data.targets[after, 0, 0]])
        fold = {
            "training_mondays": boundary,
            "evaluation_mondays": end - boundary,
            "training_last_target": str(data.records.iloc[before]["last_target"].max()),
            "evaluation_first_origin": str(data.records.iloc[after]["timestamp"].min()),
        }
        if pd.Timestamp(fold["training_last_target"]) >= pd.Timestamp(
            fold["evaluation_first_origin"]
        ):
            raise ValueError("Monday expanding-window labels have not matured before evaluation.")
        folds.append(fold)
        for i, columns in enumerate(candidates):
            fitted = fit_pattern(earlier, data.targets[before, 0], dates[before], columns)
            probabilities = pattern_predictions(fitted, later)[0][:, 0]
            gain = baseline_loss - movement_loss(data.targets[after, 0], probabilities)
            fold_results[i].append(float(pd.Series(gain).groupby(dates[after]).mean().mean()))
    ranked = sorted(
        range(len(candidates)), key=lambda i: float(np.mean(fold_results[i])), reverse=True
    )
    eligible = [
        i
        for i in ranked
        if np.mean(fold_results[i]) > 0 and sum(gain > 0 for gain in fold_results[i]) >= 2
    ]
    columns = candidates[eligible[0]] if eligible else []
    fitted = fit_pattern(states[training], data.targets[training, 0], dates[training], columns)
    fitted["feature_names"] = [data.names[i] for i in columns]
    diagnostics = {
        "method": "Predeclared single-feature and pair hypotheses; three expanding training-only windows.",
        "preprocessing": "Scaler and quantile boundaries refitted on each earlier window only.",
        "candidate_count": len(candidates),
        "folds": folds,
        "selected_pattern": fitted["feature_names"],
        "selection": "Positive mean exact-rung log-loss gain and improvement in at least two folds; otherwise Monday prior.",
        "ranked_patterns": [
            {
                "features": [data.names[j] for j in candidates[i]],
                "fold_log_loss_gains": fold_results[i],
                "mean_log_loss_gain": float(np.mean(fold_results[i])),
                "positive_folds": sum(gain > 0 for gain in fold_results[i]),
            }
            for i in ranked
        ],
        "training_cells": fitted["cells"] if columns else {},
        "limitations": [
            "Hypotheses compete on training windows; fold scores are not an independent significance test.",
            "Multiple comparisons and shared market moves can create apparent correlations.",
            "Validation selects the deployable backend; calibration and test are separate chronological segments.",
        ],
    }
    return fitted, diagnostics


def block_comparison(actual, model, baseline, dates, seed=42):
    weeks = np.unique(dates)
    if len(weeks) < 8:
        return {"mondays": len(weeks), "reason": "Too few Mondays for four-week block intervals."}
    model_tokens = movement_tokens(model[0], True)
    baseline_tokens = movement_tokens(baseline[0], True)
    difference = {
        "step_log_loss_gain": movement_loss(actual, baseline[0]) - movement_loss(actual, model[0]),
        "step_accuracy_gain": (model_tokens == actual[:, 0]).astype(float)
        - (baseline_tokens == actual[:, 0]),
        "direction_accuracy_gain": (np.sign(model_tokens - 3) == np.sign(actual[:, 0] - 3)).astype(
            float
        )
        - (np.sign(baseline_tokens - 3) == np.sign(actual[:, 0] - 3)),
    }
    values = pd.DataFrame(difference).groupby(dates).mean().loc[weeks].to_numpy()
    rng = np.random.default_rng(seed)
    samples = []
    for _ in range(500):
        starts = rng.integers(0, len(weeks) - 3, size=(len(weeks) + 3) // 4)
        indices = (starts[:, None] + np.arange(4)).ravel()[: len(weeks)]
        samples.append(values[indices].mean(axis=0))
    lower, upper = np.quantile(samples, [0.025, 0.975], axis=0)
    return {
        "mondays": len(weeks),
        "method": "500 paired moving-block bootstrap draws, four consecutive Mondays per block; all stocks stay together.",
        "weighting": "Equal weight per Monday, not independent stock rows.",
        "gains": {
            name: {
                "estimate": float(values[:, i].mean()),
                "interval_95": [float(lower[i]), float(upper[i])],
            }
            for i, name in enumerate(difference)
        },
    }


def direction_table(pattern):
    return [
        {
            "state": key,
            "samples": cell["samples"],
            "mondays": cell["mondays"],
            "direction_probabilities": dict(
                zip(
                    ("down", "flat", "up"),
                    direction_probabilities(np.asarray(cell["probabilities"][0])[None])[0].tolist(),
                )
            ),
        }
        for key, cell in pattern["cells"].items()
    ]
