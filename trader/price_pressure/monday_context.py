import numpy as np
import pandas as pd

from .candle_states import symbolic_bars

MONDAY_NAMES = [
    f"monday_lag_{lag}_{field}"
    for lag in range(1, 5)
    for field in ("step_state", "body_direction", "spread_bucket", "age_weeks")
]


def monday_target(timing, frequency):
    result = timing[..., 6] == 0
    if frequency == "hourly":
        result &= (timing[..., 1] == 1) & (timing[..., 3] == 0) & (timing[..., 4] == 2)
    return result


class MondayContext:
    def __init__(self, frame, frequency):
        self.stamps = pd.DatetimeIndex(frame["timestamp"]).as_unit("ns")
        local = self.stamps.tz_convert("America/New_York") if frequency == "hourly" else self.stamps
        selected = local.weekday == 0
        if frequency == "hourly":
            selected &= (local.hour == 9) & (local.minute == 30)
        symbols, known = symbolic_bars(frame)
        self.indices = np.flatnonzero(selected & known)
        self.dates = local.normalize()
        self.symbols = symbols
        self.frequency = frequency

    def snapshot(self, stamp):
        stamp = pd.Timestamp(stamp).as_unit("ns")
        available = np.searchsorted(self.stamps[self.indices].asi8, stamp.value, side="right")
        if available < 4:
            return None
        local = stamp.tz_convert("America/New_York") if self.frequency == "hourly" else stamp
        next_monday = local.normalize() + pd.offsets.Week(weekday=0)
        result = []
        for index in self.indices[available - 4 : available][::-1]:
            age = (next_monday.date() - self.dates[index].date()).days // 7
            result.extend([*self.symbols[index, :3], age])
        return np.asarray(result, dtype=np.float32)
