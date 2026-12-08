import math
from collections import deque
from datetime import datetime, timedelta
from ipaddress import IPv6Address, IPv6Network, ip_address

from ..shared.errors import Failure, RateLimitError


def _client_key(address: str) -> str:
    try:
        parsed = ip_address(address)
    except ValueError:
        return address
    if isinstance(parsed, IPv6Address):
        if parsed.ipv4_mapped is not None:
            return str(parsed.ipv4_mapped)
        return str(IPv6Network((parsed, 64), strict=False))
    return str(parsed)


class FailedAttempts:
    """Authentication attempts per client address, kept in memory for one web process.

    An attempt is counted before the credential is checked and forgiven once it proves valid,
    so concurrent attempts cannot all pass the limit. IPv6 clients are counted per /64.
    """

    def __init__(self, limit: int, window: timedelta) -> None:
        self._limit: int = limit
        self._window: timedelta = window
        self._attempts: dict[str, deque[datetime]] = {}
        self._swept_at: datetime | None = None

    def retry_after(self, address: str, now: datetime) -> int | None:
        attempts = self._attempts.get(_client_key(address))
        recent = [] if attempts is None else [at for at in attempts if at + self._window > now]
        if len(recent) < self._limit:
            return None
        return max(1, math.ceil((min(recent[-self._limit :]) + self._window - now).total_seconds()))

    def attempt(self, address: str, now: datetime) -> None:
        self._sweep(now)
        retry_after = self.retry_after(address, now)
        if retry_after is not None:
            raise RateLimitError(Failure.RATE_LIMITED, retry_after)
        self._attempts.setdefault(_client_key(address), deque()).append(now)

    def forgive(self, address: str, at: datetime) -> None:
        key = _client_key(address)
        attempts = self._attempts.get(key)
        if attempts is None:
            return
        try:
            attempts.remove(at)
        except ValueError:
            return
        if not attempts:
            del self._attempts[key]

    def _sweep(self, now: datetime) -> None:
        if self._swept_at is not None and now - self._swept_at < self._window:
            return
        self._swept_at = now
        for key in list(self._attempts):
            attempts = self._attempts[key]
            while attempts and attempts[0] + self._window <= now:
                attempts.popleft()
            if not attempts:
                del self._attempts[key]

    def __len__(self) -> int:
        return len(self._attempts)
