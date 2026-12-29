from dataclasses import dataclass

import numpy as np
from sklearn.neighbors import NearestNeighbors
from threadpoolctl import threadpool_limits

from .monday_research import prior_probabilities
from .path_models import predict_rows


@dataclass
class AnalogModel:
    neighbors: NearestNeighbors
    targets: np.ndarray
    dates: np.ndarray
    prior: list


def fit_analog(rows, targets, dates, neighbors=64):
    model = NearestNeighbors(n_neighbors=min(neighbors, len(rows)), algorithm="brute", n_jobs=2)
    with threadpool_limits(limits=2):
        model.fit(rows.astype(float) / 6)
    return AnalogModel(model, targets, dates, prior_probabilities(targets))


def analog_predictions(model, rows):
    outputs = [np.zeros((len(rows), len(prior))) for prior in model.prior]
    with threadpool_limits(limits=2):
        distances, indices = model.neighbors.kneighbors(rows.astype(float) / 6)
    for i, (distance, selected) in enumerate(zip(distances, indices)):
        dates = model.dates[selected]
        _, inverse, count = np.unique(dates, return_inverse=True, return_counts=True)
        weights = 1 / (distance + 0.1) / count[inverse]
        weights *= len(np.unique(dates)) / weights.sum()
        for head, prior in enumerate(model.prior):
            outputs[head][i] = (
                np.bincount(model.targets[selected, head], weights=weights, minlength=len(prior))
                + 8 * prior
            ) / (weights.sum() + 8)
    return outputs


def gate_columns(names, columns):
    events = (
        "triangle_known",
        "breakout_up_known",
        "breakout_down_known",
        "retest_up_known",
        "retest_down_known",
        "failed_up_known",
        "failed_down_known",
        "top_setup_known",
        "bottom_setup_known",
        "shoulders_setup_known",
    )
    return np.asarray(
        [
            j
            for j, i in enumerate(columns)
            if names[i].startswith(("shape_fast_60_", "shape_strict_60_"))
            and names[i].endswith(events)
        ],
        dtype=int,
    )


def predict_entry(entry, rows):
    if entry["kind"] == "analog":
        return analog_predictions(entry["object"], rows[:, : entry["feature_count"]])
    if entry["kind"] == "gated":
        active = (rows[:, entry["gate_columns"]] == 1).any(axis=1)
        result = [np.tile(p, (len(rows), 1)) for p in entry["prior"]]
        if active.any():
            for destination, values in zip(result, predict_rows(entry["object"], rows[active])):
                destination[active] = values
        return result
    return predict_rows(entry["object"], rows)
