from __future__ import annotations

import threading
import time


class SubscriptionBudget:
    def __init__(self, limit: int = 199):
        self.limit = limit
        self.lock = threading.Lock()
        self.request_lock = threading.Lock()
        self.last_request_at = 0.0
        self.recorder_slots = 0
        self.recorder_client_id: int | None = None
        self.leases: dict[tuple[object, int], str] = {}
        self.option_leases: dict[tuple, tuple[object, int]] = {}
        self.retiring: dict[tuple[object, int], tuple[str, float]] = {}
        self.next_history_at = 0.0
        self.history_sending = False

    def reserve_recorder(self, slots: int, client_id: int | None = None) -> None:
        if not 0 <= slots <= self.limit:
            raise ValueError(f"Recorder reservation must be between 0 and {self.limit}.")
        with self.lock:
            self.recorder_slots = slots
            self.recorder_client_id = client_id

    def capacity(self, role: str) -> int:
        with self.lock:
            return self.recorder_slots if role == "recorder" else self.limit - self.recorder_slots

    def acquire(self, owner: object, req_id: int, role: str) -> bool:
        with self.lock:
            return self._acquire(owner, req_id, role)

    def _acquire(self, owner: object, req_id: int, role: str) -> bool:
        now = time.monotonic()
        self.retiring = {key: value for key, value in self.retiring.items() if value[1] > now}
        key = owner, req_id
        if key in self.leases:
            return True
        capacity = self.recorder_slots if role == "recorder" else self.limit - self.recorder_slots
        used = sum(value == role for value in self.leases.values())
        used += sum(value[0] == role for value in self.retiring.values())
        if used >= capacity or len(self.leases) + len(self.retiring) >= self.limit:
            return False
        self.leases[key] = role
        return True

    def acquire_option(self, owner: object, req_id: int, role: str, identity: tuple) -> bool:
        with self.lock:
            existing = self.option_leases.get(identity)
            if existing is not None and existing != (owner, req_id):
                return False
            if not self._acquire(owner, req_id, role):
                return False
            self.option_leases[identity] = owner, req_id
            return True

    def release(self, owner: object, req_id: int, pause: float) -> None:
        with self.lock:
            key = owner, req_id
            role = self.leases.pop(key, None)
            self.option_leases = {identity: lease for identity, lease in self.option_leases.items()
                                  if lease != key}
            if role is not None:
                self.retiring[key] = role, time.monotonic() + pause

    def disconnect(self, owner: object, role: str) -> None:
        with self.lock:
            self.leases = {key: value for key, value in self.leases.items() if key[0] is not owner}
            self.retiring = {key: value for key, value in self.retiring.items() if key[0] is not owner}
            self.option_leases = {identity: lease for identity, lease in self.option_leases.items()
                                  if lease[0] is not owner}
            if role == "recorder":
                self.recorder_slots = 0
                self.recorder_client_id = None

    def reserve_history(self, now: float) -> bool:
        with self.lock:
            if self.history_sending or now < self.next_history_at:
                return False
            self.history_sending = True
            self.next_history_at = now + 21
            return True

    def history_sent(self, next_allowed: float) -> None:
        with self.lock:
            self.next_history_at = max(self.next_history_at, next_allowed)
            self.history_sending = False
