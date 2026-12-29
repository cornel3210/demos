import copy

import numpy as np
import torch
from sklearn.ensemble import HistGradientBoostingClassifier
from threadpoolctl import threadpool_limits
from torch import nn
from torch.utils.data import DataLoader, TensorDataset

from .event_sessions import TIME_FEATURE_NAMES, default_schedule
from .events import risk_rows, survival_nll


class EventNetwork(nn.Module):
    def __init__(self, feature_count: int, bins: int, horizon: int, width: int):
        super().__init__()
        self.feature_count, self.states, self.horizon = feature_count, bins + 1, horizon
        self.embeddings = nn.Embedding(feature_count * self.states, 4)
        self.time_embeddings = nn.ModuleList(
            [nn.Embedding(size, 4) for size in (horizon + 1, 2, 2, 7, 3, horizon + 1, 5, 2)]
        )
        self.register_buffer("offsets", torch.arange(feature_count) * self.states)
        self.head = nn.Sequential(
            nn.Linear(feature_count * 4 + len(TIME_FEATURE_NAMES) * 4, width),
            nn.ReLU(),
            nn.Dropout(0.1),
            nn.Linear(width, width),
            nn.ReLU(),
            nn.Dropout(0.1),
            nn.Linear(width, 3),
        )

    def forward(self, rows):
        features, times = rows[:, : self.feature_count], rows[:, self.feature_count :]
        embedded = self.embeddings(features + self.offsets).flatten(start_dim=1)
        timing = torch.cat(
            [embedding(times[:, i]) for i, embedding in enumerate(self.time_embeddings)], dim=1
        )
        return self.head(torch.cat([embedded, timing], dim=1))


def predict_hazards(
    model,
    states: np.ndarray,
    horizon: int,
    temperature: float = 1.0,
    schedule: np.ndarray | None = None,
):
    if not np.isfinite(temperature) or temperature <= 0:
        raise ValueError("Hazard temperature must be finite and positive.")
    schedule = default_schedule(len(states), horizon) if schedule is None else schedule
    rows = np.column_stack(
        [
            np.repeat(states, horizon, axis=0),
            schedule.reshape(len(states) * horizon, -1),
        ]
    ).astype(np.int64)
    if isinstance(model, EventNetwork):
        model.eval()
        with torch.no_grad():
            logits = torch.cat(
                [
                    model(torch.as_tensor(batch))
                    for batch in np.array_split(rows, max(1, len(rows) // 1024))
                ]
            ).numpy()
    else:
        with threadpool_limits(limits=2):
            observed = model.predict_proba(rows)
        probabilities = np.zeros((len(rows), 3))
        probabilities[:, model.classes_.astype(int)] = observed
        logits = np.log(probabilities.clip(1e-12, 1))
    logits = logits.astype(np.float64) / temperature
    logits -= logits.max(axis=1, keepdims=True)
    probabilities = np.exp(logits)
    probabilities /= probabilities.sum(axis=1, keepdims=True)
    return probabilities.reshape(len(states), horizon, 3)


def train_network(
    train_states,
    train_outcomes,
    train_durations,
    validation_states,
    validation_outcomes,
    validation_durations,
    bins,
    horizon,
    width,
    epochs=80,
    patience=8,
    train_schedule=None,
    validation_schedule=None,
):
    model = EventNetwork(train_states.shape[1], bins, horizon, width)
    rows, labels, _ = risk_rows(
        train_states, train_outcomes, train_durations, horizon, train_schedule
    )
    loader = DataLoader(
        TensorDataset(torch.tensor(rows), torch.tensor(labels)), batch_size=256, shuffle=True
    )
    optimizer = torch.optim.AdamW(model.parameters(), lr=0.001, weight_decay=0.001)
    best_loss, best_state, stale, best_epoch = float("inf"), None, 0, 0
    history = []
    for epoch in range(epochs):
        model.train()
        for x, y in loader:
            optimizer.zero_grad()
            loss = nn.functional.cross_entropy(model(x), y)
            if not torch.isfinite(loss):
                raise ValueError("Nonfinite event-network loss.")
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1, error_if_nonfinite=True)
            optimizer.step()
        hazards = predict_hazards(model, validation_states, horizon, schedule=validation_schedule)
        validation_loss = survival_nll(hazards, validation_outcomes, validation_durations)
        history.append({"epoch": epoch + 1, "validation_event_nll": validation_loss})
        if validation_loss < best_loss - 1e-5:
            best_loss, best_state, stale = validation_loss, copy.deepcopy(model.state_dict()), 0
            best_epoch = epoch + 1
        else:
            stale += 1
        if stale >= patience:
            break
    if best_state is None:
        raise ValueError("No finite event-network validation checkpoint.")
    model.load_state_dict(best_state)
    return model, {
        "width": width,
        "layers": 2,
        "dropout": 0.1,
        "embedding_dimension": 4,
        "learning_rate": 0.001,
        "weight_decay": 0.001,
        "batch_size": 256,
        "best_epoch": best_epoch,
        "validation_event_nll": best_loss,
        "history": history,
        "parameter_count": sum(p.numel() for p in model.parameters()),
    }


def train_boosted(
    train_states,
    train_outcomes,
    train_durations,
    validation_states,
    validation_outcomes,
    validation_durations,
    horizon,
    iterations,
    seed,
    train_schedule=None,
    validation_schedule=None,
):
    rows, labels, _ = risk_rows(
        train_states, train_outcomes, train_durations, horizon, train_schedule
    )
    if len(np.unique(labels)) < 2:
        raise ValueError("Boosted event model requires more than one at-risk outcome class.")
    model = HistGradientBoostingClassifier(
        learning_rate=0.05,
        max_iter=iterations,
        max_leaf_nodes=7,
        max_depth=3,
        min_samples_leaf=20,
        l2_regularization=1.0,
        early_stopping=False,
        random_state=seed,
    )
    with threadpool_limits(limits=2):
        model.fit(rows, labels)
    loss = survival_nll(
        predict_hazards(model, validation_states, horizon, schedule=validation_schedule),
        validation_outcomes,
        validation_durations,
    )
    return model, {
        "iterations": iterations,
        "max_depth": 3,
        "max_leaf_nodes": 7,
        "min_samples_leaf": 20,
        "learning_rate": 0.05,
        "l2_regularization": 1.0,
        "validation_event_nll": loss,
    }
