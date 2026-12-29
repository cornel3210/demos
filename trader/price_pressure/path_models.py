import copy
from dataclasses import dataclass

import numpy as np
import torch
from sklearn.ensemble import HistGradientBoostingClassifier
from threadpoolctl import threadpool_limits
from torch import nn
from torch.utils.data import DataLoader, TensorDataset

VOCABULARIES = (
    ("down3", "down2", "down1", "flat", "up1", "up2", "up3"),
    ("red", "doji", "green"),
    ("narrow", "medium", "wide"),
)
HEAD_SLICES = ((0, 7), (7, 10), (10, 13))


class PathNetwork(nn.Module):
    def __init__(self, features, horizon, width):
        super().__init__()
        self.features = features
        self.embeddings = nn.Embedding(features * 7, 2)
        self.register_buffer("offsets", torch.arange(features) * 7)
        self.time_embeddings = nn.ModuleList(
            [nn.Embedding(size, 2) for size in (horizon + 1, 2, 2, 7, 3, horizon + 1, 5, 2)]
        )
        self.head = nn.Sequential(
            nn.Linear(features * 2 + 16, width),
            nn.ReLU(),
            nn.Dropout(0.15),
            nn.Linear(width, width),
            nn.ReLU(),
            nn.Dropout(0.15),
            nn.Linear(width, 13),
        )

    def forward(self, rows):
        rows = rows.long()
        embedded = self.embeddings(rows[:, : self.features] + self.offsets).flatten(start_dim=1)
        times = torch.cat(
            [layer(rows[:, self.features + i]) for i, layer in enumerate(self.time_embeddings)],
            dim=1,
        )
        return self.head(torch.cat([embedded, times], dim=1))


@dataclass
class BoostedPath:
    classifiers: list


def flatten_rows(states, timing, valid):
    origins, steps = np.nonzero(valid)
    return np.column_stack([states[origins], timing[origins, steps]]).astype(np.int16)


def horizon_weights(horizon):
    if horizon == 1:
        return np.ones(1)
    weights = np.full(horizon, 0.5 / (horizon - 1))
    weights[0] = 0.5
    return weights


def predict_rows(model, rows):
    if isinstance(model, PathNetwork):
        model.eval()
        logits = []
        with torch.no_grad():
            for start in range(0, len(rows), 1024):
                logits.append(model(torch.as_tensor(rows[start : start + 1024])).numpy())
        logits = np.concatenate(logits)
        probabilities = []
        for begin, end in HEAD_SLICES:
            values = logits[:, begin:end].astype(np.float64)
            values -= values.max(axis=1, keepdims=True)
            values = np.exp(values)
            probabilities.append(values / values.sum(axis=1, keepdims=True))
    else:
        probabilities = []
        with threadpool_limits(limits=2):
            for classifier, vocabulary in zip(model.classifiers, VOCABULARIES):
                values = np.zeros((len(rows), len(vocabulary)))
                values[:, classifier.classes_.astype(int)] = classifier.predict_proba(rows)
                probabilities.append(values)
    if any(not np.isfinite(values).all() for values in probabilities):
        raise ValueError("Nonfinite categorical forecast probabilities.")
    return probabilities


def direction_probabilities(probabilities):
    return np.column_stack(
        [probabilities[:, :3].sum(axis=1), probabilities[:, 3], probabilities[:, 4:].sum(axis=1)]
    )


def movement_tokens(probabilities, direction_first=False):
    if not direction_first:
        return probabilities.argmax(axis=-1)
    values = probabilities.reshape(-1, 7)
    directions = direction_probabilities(values).argmax(axis=1)
    tokens = np.full(len(values), 3, dtype=int)
    for direction, begin, end in ((0, 0, 3), (2, 4, 7)):
        mask = directions == direction
        tokens[mask] = values[mask, begin:end].argmax(axis=1) + begin
    return tokens.reshape(probabilities.shape[:-1])


def selection_score(actual, probabilities, steps, baseline, horizon):
    score = 0.0
    weights = horizon_weights(horizon)
    for h in range(1, horizon + 1):
        mask = steps == h
        if not mask.any():
            continue
        labels = actual[mask, 0]
        values, base = probabilities[0][mask], baseline[0][mask]
        rows = np.arange(len(labels))
        loss = -np.log(values[rows, labels].clip(1e-10)).mean()
        base_loss = -np.log(base[rows, labels].clip(1e-10)).mean()
        directions = np.where(labels < 3, 0, np.where(labels == 3, 1, 2))
        truth = np.eye(3)[directions]
        brier = np.square(direction_probabilities(values) - truth).sum(axis=1).mean()
        base_brier = np.square(direction_probabilities(base) - truth).sum(axis=1).mean()
        score += weights[h - 1] * (
            0.7 * loss / max(base_loss, 1e-8) + 0.3 * brier / max(base_brier, 1e-8)
        )
    return float(score)


def train_path_network(
    rows,
    targets,
    validation_rows,
    validation_targets,
    baseline,
    feature_count,
    horizon,
    width,
    epochs=60,
    progress_callback=None,
    direction_weight=0.25,
):
    if not np.isfinite(direction_weight) or direction_weight <= 0:
        raise ValueError("Directional loss weight must be positive.")
    model = PathNetwork(feature_count, horizon, width)
    steps = rows[:, feature_count] - 1
    counts = np.bincount(steps, minlength=horizon)
    weights = horizon_weights(horizon)[steps] / counts[steps] * len(rows)
    loader = DataLoader(
        TensorDataset(
            torch.tensor(rows), torch.tensor(targets), torch.tensor(weights, dtype=torch.float32)
        ),
        batch_size=512,
        shuffle=True,
    )
    optimizer = torch.optim.AdamW(model.parameters(), lr=0.001, weight_decay=0.01)
    best_state, best_score, stale, best_epoch = None, float("inf"), 0, 0
    history = []
    validation_steps = validation_rows[:, feature_count]
    for epoch in range(epochs):
        model.train()
        for x, y, weight in loader:
            optimizer.zero_grad()
            logits = model(x)
            losses = [
                nn.functional.cross_entropy(logits[:, begin:end], y[:, i], reduction="none")
                for i, (begin, end) in enumerate(HEAD_SLICES)
            ]
            directions = torch.where(y[:, 0] < 3, 0, torch.where(y[:, 0] == 3, 1, 2))
            direction_logits = torch.stack(
                [
                    torch.logsumexp(logits[:, :3], dim=1),
                    logits[:, 3],
                    torch.logsumexp(logits[:, 4:7], dim=1),
                ],
                dim=1,
            )
            direction_loss = nn.functional.cross_entropy(
                direction_logits, directions, reduction="none"
            )
            loss = (
                (
                    losses[0]
                    + 0.15 * losses[1]
                    + 0.15 * losses[2]
                    + direction_weight * direction_loss
                )
                * weight
            ).mean()
            if not torch.isfinite(loss):
                raise ValueError("Nonfinite categorical-network training loss.")
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1, error_if_nonfinite=True)
            optimizer.step()
        probabilities = predict_rows(model, validation_rows)
        score = selection_score(
            validation_targets, probabilities, validation_steps, baseline, horizon
        )
        history.append({"epoch": epoch + 1, "validation_score": score})
        if progress_callback:
            progress_callback(history[-1])
        if score < best_score - 1e-4:
            best_state, best_score, stale, best_epoch = (
                copy.deepcopy(model.state_dict()),
                score,
                0,
                epoch + 1,
            )
        else:
            stale += 1
        if stale >= 8:
            break
    if best_state is None:
        raise ValueError("No finite categorical-network checkpoint.")
    model.load_state_dict(best_state)
    return model, {
        "width": width,
        "best_epoch": best_epoch,
        "validation_score": best_score,
        "history": history,
        "parameters": sum(p.numel() for p in model.parameters()),
        "direction_weight": direction_weight,
    }


def train_path_boosted(
    rows,
    targets,
    validation_rows,
    validation_targets,
    baseline,
    feature_count,
    horizon,
    iterations,
    seed,
):
    steps = rows[:, feature_count] - 1
    counts = np.bincount(steps, minlength=horizon)
    weights = horizon_weights(horizon)[steps] / counts[steps] * len(rows)
    classifiers = []
    with threadpool_limits(limits=2):
        for head in range(3):
            if len(np.unique(targets[:, head])) < 2:
                raise ValueError(
                    "Categorical training requires variation in every candle component."
                )
            model = HistGradientBoostingClassifier(
                max_iter=iterations,
                learning_rate=0.05,
                max_leaf_nodes=7,
                max_depth=3,
                min_samples_leaf=50,
                l2_regularization=10,
                max_bins=16,
                early_stopping=False,
                random_state=seed,
            )
            model.fit(rows, targets[:, head], sample_weight=weights)
            classifiers.append(model)
    model = BoostedPath(classifiers)
    score = selection_score(
        validation_targets,
        predict_rows(model, validation_rows),
        validation_rows[:, feature_count],
        baseline,
        horizon,
    )
    return model, {
        "iterations": iterations,
        "max_depth": 3,
        "max_leaf_nodes": 7,
        "validation_score": score,
    }
