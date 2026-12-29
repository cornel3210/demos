import copy
import json
import sys
import time
from pathlib import Path

import numpy as np
import torch
from torch import nn
from torch.utils.data import ConcatDataset, DataLoader, Dataset

from .data import FEATURE_NAMES
from .indicators import INDICATOR_FEATURE_NAMES
from .losses import masked_mean
from .model import QuantizedPatchTransformer
from .pipeline import Panel, write_json


class NextStateWindows(Dataset):
    def __init__(
        self,
        states: np.ndarray,
        origins: np.ndarray,
        lookback: int,
        patch_size: int,
        stride: int,
        lower_bound: int,
        upper_bound: int,
    ):
        if (
            states.ndim != 2
            or not np.issubdtype(states.dtype, np.integer)
            or not len(origins)
            or origins.min() < lookback - 1
            or origins.max() + stride >= len(states)
            or lower_bound > upper_bound
            or lookback < patch_size
            or stride < 1
            or (lookback - patch_size) % stride
        ):
            raise ValueError("Invalid next-state windows or target bounds.")
        self.states = torch.as_tensor(states, dtype=torch.long)
        self.origins = origins
        self.lookback, self.patch_size, self.stride = lookback, patch_size, stride
        self.tokens = (lookback - patch_size) // stride + 1
        self.lower_bound, self.upper_bound = lower_bound, upper_bound

    def __len__(self):
        return len(self.origins)

    def __getitem__(self, index):
        origin = int(self.origins[index])
        start = origin - self.lookback + 1
        # Each next token shares past bars; only its newly arriving suffix is a target.
        target_start = start + self.patch_size
        targets = self.states[target_start : origin + self.stride + 1].reshape(
            self.tokens, self.stride, -1
        )
        rows = torch.arange(target_start, origin + self.stride + 1).reshape(
            self.tokens, self.stride
        )
        valid = (rows >= self.lower_bound) & (rows <= self.upper_bound)
        return self.states[start : origin + 1], targets, valid


def next_state_loss(
    logits: torch.Tensor,
    targets: torch.Tensor,
    rows: torch.Tensor,
    model: QuantizedPatchTransformer,
) -> tuple[torch.Tensor, torch.Tensor]:
    if logits.shape[:-1] != targets.shape or rows.shape != targets.shape[:-1]:
        raise ValueError("Next-state predictions, targets and split masks must align.")
    if targets.dtype != torch.long or rows.dtype != torch.bool:
        raise ValueError("Next-state targets must be integer states with boolean split masks.")
    valid = rows[..., None] & ((targets != 0) | ~model.continuous_targets)
    if not valid.any():
        raise ValueError("No available next-state targets in this batch.")
    first_valid = model.valid_states.long().argmax(dim=-1)
    safe_targets = torch.where(valid, targets, first_valid)
    if (
        (safe_targets < 0).any()
        or (safe_targets >= model.states).any()
        or not model.valid_states[
            torch.arange(model.feature_count, device=targets.device), safe_targets
        ].all()
    ):
        raise ValueError("Next-state target is outside its feature vocabulary.")
    losses = nn.functional.cross_entropy(
        logits.reshape(-1, model.states), safe_targets.reshape(-1), reduction="none"
    ).reshape_as(targets)
    return masked_mean(losses, valid), valid


def evaluate_next_states(
    model: QuantizedPatchTransformer, loader: DataLoader, names: list[str]
) -> dict:
    model.eval()
    counts = np.zeros(len(names), dtype=np.int64)
    correct = np.zeros_like(counts)
    persistence = np.zeros_like(counts)
    loss_sum = 0.0
    with torch.no_grad():
        for x, y, rows in loader:
            logits = model.pretraining_logits(x)
            loss, valid = next_state_loss(logits, y, rows, model)
            count = int(valid.sum())
            loss_sum += float(loss) * count
            counts += valid.sum(dim=(0, 1, 2)).numpy()
            correct += ((logits.argmax(dim=-1) == y) & valid).sum(dim=(0, 1, 2)).numpy()
            last_observed = x[:, model.patch_size - 1 :: model.patch_stride, None]
            persistence += ((last_observed == y) & valid).sum(dim=(0, 1, 2)).numpy()
    if not counts.sum():
        raise ValueError("No next-state validation labels.")
    groups = {}
    for group, selected in (
        ("all_features", list(range(len(names)))),
        ("price_candles", [i for i, name in enumerate(names) if name in FEATURE_NAMES]),
        ("indicators", [i for i, name in enumerate(names) if name in INDICATOR_FEATURE_NAMES]),
    ):
        count = int(counts[selected].sum())
        if count:
            groups[group] = {
                "state_labels": count,
                "accuracy": float(correct[selected].sum() / count),
                "persistence_accuracy": float(persistence[selected].sum() / count),
            }
    return {"cross_entropy": loss_sum / int(counts.sum()), "groups": groups}


def pretrain_next_states(
    model: QuantizedPatchTransformer,
    panels: list[Panel],
    inputs: list[np.ndarray],
    names: list[str],
    output: Path,
    epochs: int,
    batch_size: int,
    learning_rate: float,
    patience: int = 3,
    progress: bool = False,
) -> dict:
    if epochs < 1 or patience < 1 or not np.isfinite(learning_rate) or learning_rate <= 0:
        raise ValueError("Pretraining epochs, patience and learning rate must be positive.")
    if not panels or len(panels) != len(inputs) or len(names) != model.feature_count:
        raise ValueError("Pretraining panels, states and feature schema must match.")
    loaders = {}
    for split in ("train", "validation"):
        datasets = []
        for panel, states in zip(panels, inputs):
            origins = panel.splits[split]
            datasets.append(
                NextStateWindows(
                    states,
                    origins,
                    model.raw_lookback,
                    model.patch_size,
                    model.patch_stride,
                    0 if split == "train" else int(origins[0]),
                    int(origins[-1]) + model.patch_stride,
                )
            )
        loaders[split] = DataLoader(
            ConcatDataset(datasets), batch_size=batch_size, shuffle=split == "train"
        )
    optimizer = torch.optim.AdamW(model.parameters(), lr=learning_rate, weight_decay=0.01)
    best_loss, best_state, best_metrics, stale = float("inf"), None, None, 0
    best_epoch = 0
    history = []
    started = last_update = time.monotonic()
    for epoch in range(epochs):
        model.train()
        total, count = 0.0, 0
        for batch, (x, y, rows) in enumerate(loaders["train"]):
            optimizer.zero_grad()
            loss, valid = next_state_loss(model.pretraining_logits(x), y, rows, model)
            if not torch.isfinite(loss):
                raise ValueError("Nonfinite autoregressive pretraining loss.")
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1, error_if_nonfinite=True)
            optimizer.step()
            size = int(valid.sum())
            total += float(loss.detach()) * size
            count += size
            if progress and time.monotonic() - last_update >= 30:
                update = {
                    "status": "training",
                    "stage": "pretraining",
                    "epoch": epoch + 1,
                    "batch": batch + 1,
                    "batches_per_epoch": len(loaders["train"]),
                    "elapsed_seconds": round(time.monotonic() - started, 1),
                }
                write_json(output / "progress.json", update)
                print(json.dumps(update), file=sys.stderr, flush=True)
                last_update = time.monotonic()
        validation = evaluate_next_states(model, loaders["validation"], names)
        if not np.isfinite(validation["cross_entropy"]):
            raise ValueError("Nonfinite next-state validation loss.")
        history.append(
            {
                "epoch": epoch + 1,
                "train_loss": total / count,
                "validation_loss": validation["cross_entropy"],
                "elapsed_seconds": round(time.monotonic() - started, 1),
            }
        )
        if validation["cross_entropy"] < best_loss - 1e-5:
            best_loss, best_state, best_metrics = (
                validation["cross_entropy"],
                copy.deepcopy(model.state_dict()),
                validation,
            )
            stale = 0
            best_epoch = epoch + 1
            torch.save(best_state, output / "pretraining_checkpoint.pt")
        else:
            stale += 1
        write_json(
            output / "progress.json",
            {"status": "training", "stage": "pretraining", "history": history},
        )
        if progress:
            print(json.dumps({"stage": "pretraining", **history[-1]}), file=sys.stderr, flush=True)
        if stale >= patience:
            break
    if best_state is None:
        raise ValueError("No finite autoregressive checkpoint.")
    model.load_state_dict(best_state)
    result = {
        "objective": "causal next-state prediction of only the newly arriving bars",
        "epochs_run": len(history),
        "best_epoch": best_epoch,
        "new_bars_per_token": model.patch_stride,
        "learning_rate": learning_rate,
        "patience": patience,
        "history": history,
        "validation": best_metrics,
        "interpretation": "State accuracy is not price-direction/trading accuracy; compare persistence.",
    }
    write_json(output / "pretraining_report.json", result)
    return result
