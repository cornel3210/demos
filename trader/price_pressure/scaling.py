from dataclasses import dataclass

import numpy as np


def robust_location_scale(values: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    if values.ndim != 2 or len(values) < 2 or not np.isfinite(values).all():
        raise ValueError("Scaling requires at least two finite training observations.")
    center = np.median(values, axis=0)
    lower, upper = np.quantile(values, [0.25, 0.75], axis=0)
    spread = (upper - lower) / 1.349
    standard = values.std(axis=0)
    scale = np.where(spread > 1e-6, spread, np.where(standard > 1e-6, standard, 1.0))
    return center, scale


def bounded_feature(name: str) -> bool:
    bounded_suffixes = (
        "_hh",
        "_hl",
        "_lh",
        "_ll",
        "_structure_known",
        "_structure_direction",
        "_structure_break",
        "_crossing_rate_20",
        "_bars_since_crossing",
        "_phase_sin",
        "_phase_cos",
        "_phase_known",
        "_known",
        "_direction",
        "_fraction",
        "_regime",
    )
    return name in ("close_location", "rsi", "rsi_change", "step_state") or name.endswith(
        ("_bucket", "_step_state", "_trend_direction", *bounded_suffixes)
    )


@dataclass(frozen=True)
class FeatureScaler:
    names: list[str]
    center: np.ndarray
    scale: np.ndarray
    bounded: np.ndarray
    clip: float

    @classmethod
    def fit(cls, training: np.ndarray, names: list[str], clip: float = 8.0) -> "FeatureScaler":
        if (
            training.ndim != 2
            or training.shape[1] != len(names)
            or not np.isfinite(clip)
            or clip <= 0
        ):
            raise ValueError(
                "Feature names must match data, and the clipping limit must be positive."
            )
        center, scale = robust_location_scale(training)
        bounded = np.array([bounded_feature(name) for name in names])
        center[bounded], scale[bounded] = 0, 1
        return cls(names, center, scale, bounded, clip)

    def transform(self, values: np.ndarray) -> np.ndarray:
        if values.shape[-1] != len(self.names) or not np.isfinite(values).all():
            raise ValueError("Invalid inputs for saved feature scaler.")
        normalized = (values - self.center) / self.scale
        normalized[..., ~self.bounded] = np.clip(
            normalized[..., ~self.bounded], -self.clip, self.clip
        )
        return normalized.astype(np.float32)

    def metadata(self) -> dict:
        return {
            "method": "training-only median/IQR with std fallback; bounded features unchanged",
            "names": self.names,
            "center": self.center.tolist(),
            "scale": self.scale.tolist(),
            "bounded": self.bounded.tolist(),
            "clip": self.clip,
        }

    @classmethod
    def restore(cls, metadata: dict) -> "FeatureScaler":
        names = metadata["names"]
        center, scale = np.array(metadata["center"]), np.array(metadata["scale"])
        bounded = np.array(metadata["bounded"], dtype=bool)
        clip = float(metadata["clip"])
        if (
            center.ndim != 1
            or len(names) != len(center)
            or center.shape != scale.shape
            or center.shape != bounded.shape
            or not np.isfinite(center).all()
            or not np.isfinite(scale).all()
            or (scale <= 0).any()
            or not np.isfinite(clip)
            or clip <= 0
        ):
            raise ValueError("Invalid saved feature-scaling metadata.")
        return cls(names, center, scale, bounded, clip)
