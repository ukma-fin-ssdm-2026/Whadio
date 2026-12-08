import math
from collections import deque
from datetime import datetime, timedelta

from ..shared.errors import Failure, RateLimitError


class FailedAttempts:
    """Failed authentications per client address, kept in memory for one web process."""

    def __init__(self, limit: int, window: timedelta) -> None:
        self._limit: int = limit
        self._window: timedelta = window
        self._failures: dict[str, deque[datetime]] = {}

    def check(self, address: str, now: datetime) -> None:
        failures = self._recent(address, now)
        if len(failures) >= self._limit:
            retry_after = failures[0] + self._window - now
            raise RateLimitError(
                Failure.RATE_LIMITED, max(1, math.ceil(retry_after.total_seconds()))
            )

    def record(self, address: str, now: datetime) -> None:
        self._recent(address, now).append(now)

    def _recent(self, address: str, now: datetime) -> deque[datetime]:
        failures = self._failures.setdefault(address, deque())
        while failures and failures[0] + self._window <= now:
            failures.popleft()
        return failures
