import exchange_calendars as xcals
import numpy as np
import pandas as pd

TIME_FEATURE_NAMES = (
    "forecast_step",
    "opening_bar",
    "closing_bar",
    "session_bar_index",
    "duration_half_hours",
    "sessions_since_origin",
    "weekday",
    "short_session",
)


def default_schedule(samples, horizon):
    values = np.zeros((samples, horizon, len(TIME_FEATURE_NAMES)), dtype=np.int64)
    values[:, :, 0] = np.arange(1, horizon + 1)
    return values


def hourly_calendar(start, end):
    calendar = xcals.get_calendar("XNYS", start=start, end=end)
    timestamps, values = [], []
    for session_index, session in enumerate(calendar.sessions):
        opened, closed = calendar.session_open(session), calendar.session_close(session)
        starts = pd.date_range(opened, closed, freq="h", inclusive="left")
        short = (closed - opened) < pd.Timedelta(minutes=390)
        for bar_index, stamp in enumerate(starts):
            minutes = min(60, int((closed - stamp).total_seconds() / 60))
            if minutes not in (30, 60) or bar_index > 6:
                raise ValueError("Unsupported NYSE session-bar duration or position.")
            timestamps.append(stamp)
            values.append(
                [
                    0,
                    int(bar_index == 0),
                    int(bar_index == len(starts) - 1),
                    bar_index,
                    minutes // 30,
                    session_index,
                    stamp.weekday(),
                    int(short),
                ]
            )
    return pd.DatetimeIndex(timestamps), np.array(values, dtype=np.int64)


def event_schedules(stamps, origins, horizon, frequency):
    if frequency == "daily":
        return default_schedule(len(origins), horizon), np.ones(len(origins), dtype=bool)
    if frequency != "hourly":
        raise ValueError("Event frequency must be daily or hourly.")
    stamps = pd.DatetimeIndex(pd.to_datetime(stamps, utc=True))
    begin = (stamps[0] - pd.Timedelta(days=7)).date()
    end = (stamps[-1] + pd.Timedelta(days=45)).date()
    calendar, values = hourly_calendar(begin, end)
    lookup = {stamp.value: i for i, stamp in enumerate(calendar)}
    schedule = default_schedule(len(origins), horizon)
    eligible = np.zeros(len(origins), dtype=bool)
    for j, origin in enumerate(origins):
        index = lookup.get(stamps[int(origin)].value)
        if index is None or index + horizon >= len(calendar):
            continue
        targets = calendar[index + 1 : index + horizon + 1]
        observed = stamps[int(origin) + 1 : int(origin) + horizon + 1]
        if not targets.equals(observed):
            continue
        schedule[j] = values[index + 1 : index + horizon + 1]
        schedule[j, :, 0] = np.arange(1, horizon + 1)
        schedule[j, :, 5] -= values[index, 5]
        eligible[j] = True
    return schedule, eligible


def forecast_schedule(origin, horizon, frequency):
    if frequency == "daily":
        return default_schedule(1, horizon)
    stamp = pd.Timestamp(origin)
    calendar, values = hourly_calendar(
        (stamp - pd.Timedelta(days=7)).date(), (stamp + pd.Timedelta(days=45)).date()
    )
    locations = np.flatnonzero(calendar == stamp)
    if len(locations) != 1:
        raise ValueError("Forecast origin is not a scheduled NYSE regular-session hourly bar.")
    index = int(locations[0])
    schedule = values[index + 1 : index + horizon + 1].copy()[None]
    schedule[0, :, 0] = np.arange(1, horizon + 1)
    schedule[0, :, 5] -= values[index, 5]
    return schedule
