from dataclasses import dataclass

import numpy as np


def feature_kind(name: str) -> str:
    if name.endswith(("_bucket", "_step_state")) or name == "step_state":
        return "ordinal"
    if name.endswith(("_direction", "_regime")):
        return "direction"
    if name.endswith(("_known", "_structure_break", "_hh", "_hl", "_lh", "_ll")):
        return "binary"
    return "continuous"


def availability_feature(name: str) -> str | None:
    if name.startswith("day_") and "_bar_" in name:
        for suffix in ("_step_state", "_body_direction", "_spread_bucket"):
            if name.endswith(suffix):
                return name.removesuffix(suffix) + "_known"
    if name.startswith("day_") and "_bar_" in name and name.endswith("_close_atr"):
        return name.removesuffix("_close_atr") + "_known"
    if name.endswith(("_phase_sin", "_phase_cos")):
        return name.rsplit("_phase_", 1)[0] + "_phase_known"
    if name.startswith("pullback_") or name in (
        "burst_age_fraction",
        "burst_leg_size_atr",
        "burst_leg_duration_fraction",
        "burst_leg_speed_atr",
        "burst_followthrough_atr",
        "burst_progress_velocity_atr",
        "burst_progress_acceleration_atr",
    ):
        return "burst_context_known"
    return None


@dataclass(frozen=True)
class FeatureQuantizer:
    names: list[str]
    bins: int
    kinds: list[str]
    edges: list[np.ndarray]
    availability: list[int | None]
    occupied_training_states: list[int]

    @classmethod
    def fit(cls, training: np.ndarray, names: list[str], bins: int = 6) -> "FeatureQuantizer":
        if not isinstance(bins, int) or isinstance(bins, bool) or bins < 2:
            raise ValueError("Quantization requires at least two bins.")
        if training.ndim != 2 or training.shape[1] != len(names) or not np.isfinite(training).all():
            raise ValueError("Quantization requires finite training data matching feature names.")
        kinds = [feature_kind(name) for name in names]
        availability = []
        edges = []
        occupied = []
        for i, name in enumerate(names):
            mask_name = availability_feature(name)
            mask_index = names.index(mask_name) if mask_name is not None else None
            availability.append(mask_index)
            valid = (
                training[:, mask_index] > 0
                if mask_index is not None
                else np.ones(len(training), dtype=bool)
            )
            values = training[valid, i]
            if not len(values):
                raise ValueError(f"No available training observations to quantize {name}.")
            if kinds[i] == "continuous":
                values = np.round(values.astype(np.float64), 6)
                thresholds = np.quantile(values, np.arange(1, bins) / bins)
                states = np.searchsorted(thresholds, values, side="right") + 1
            else:
                allowed = (
                    list(range(bins + 1))
                    if kinds[i] == "ordinal"
                    else [-1, 0, 1]
                    if kinds[i] == "direction"
                    else [0, 1]
                )
                if not np.isin(values, allowed).all():
                    raise ValueError(f"Invalid categorical values in {name}.")
                thresholds = np.array([], dtype=float)
                states = values + (1 if kinds[i] == "direction" else 0)
            edges.append(thresholds)
            occupied.append(len(np.unique(states)))
        return cls(names, bins, kinds, edges, availability, occupied)

    def transform(self, values: np.ndarray) -> np.ndarray:
        if values.ndim != 2 or values.shape[1] != len(self.names) or not np.isfinite(values).all():
            raise ValueError("Invalid inputs for saved feature quantizer.")
        result = np.empty(values.shape, dtype=np.int64)
        for i, kind in enumerate(self.kinds):
            if kind == "continuous":
                continuous = np.round(values[:, i].astype(np.float64), 6)
                result[:, i] = np.searchsorted(self.edges[i], continuous, side="right") + 1
                mask = self.availability[i]
                if mask is not None:
                    result[values[:, mask] == 0, i] = 0
            else:
                allowed = (
                    list(range(self.bins + 1))
                    if kind == "ordinal"
                    else [-1, 0, 1]
                    if kind == "direction"
                    else [0, 1]
                )
                if not np.isin(values[:, i], allowed).all():
                    raise ValueError(f"Invalid categorical values in {self.names[i]}.")
                result[:, i] = values[:, i] + (1 if kind == "direction" else 0)
        return result

    def metadata(self) -> dict:
        return {
            "method": "training-only normalized quantiles; categorical flags/directions preserved",
            "names": self.names,
            "bins": self.bins,
            "kinds": self.kinds,
            "edges": [edge.tolist() for edge in self.edges],
            "availability": self.availability,
            "occupied_training_states": self.occupied_training_states,
            "unavailable_continuous_state": 0,
            "round_decimals": 6,
            "tied_values": "Equal quantile boundaries can leave intervals empty; occupancy is reported.",
        }

    @classmethod
    def restore(cls, metadata: dict) -> "FeatureQuantizer":
        names, bins = metadata["names"], metadata["bins"]
        kinds = metadata["kinds"]
        edges = [np.array(edge, dtype=float) for edge in metadata["edges"]]
        availability = metadata["availability"]
        occupied = metadata["occupied_training_states"]
        if (
            metadata.get("round_decimals") != 6
            or not isinstance(bins, int)
            or isinstance(bins, bool)
            or bins < 2
            or any(len(items) != len(names) for items in (kinds, edges, availability, occupied))
            or kinds != [feature_kind(name) for name in names]
        ):
            raise ValueError("Invalid saved quantizer schema.")
        for i, name in enumerate(names):
            expected_mask = availability_feature(name)
            expected_index = names.index(expected_mask) if expected_mask is not None else None
            if (
                availability[i] != expected_index
                or edges[i].ndim != 1
                or not np.isfinite(edges[i]).all()
            ):
                raise ValueError("Invalid saved quantizer availability or boundaries.")
            if (
                len(edges[i]) != (bins - 1 if kinds[i] == "continuous" else 0)
                or (np.diff(edges[i]) < 0).any()
            ):
                raise ValueError("Invalid saved quantizer boundary ordering.")
        return cls(names, bins, kinds, edges, availability, occupied)
