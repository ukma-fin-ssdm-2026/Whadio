from datetime import UTC, datetime, timedelta

import pytest

from ..shared.errors import Failure, RateLimitError
from .attempts import FailedAttempts

NOW = datetime(2026, 12, 8, 21, 0, tzinfo=UTC)
WINDOW = timedelta(minutes=15)


def _attempts_after(failures: int) -> FailedAttempts:
    attempts = FailedAttempts(3, WINDOW)
    for second in range(failures):
        attempts.record("203.0.113.7", NOW + timedelta(seconds=second))
    return attempts


def test_failures_below_the_limit_are_let_through() -> None:
    # Arrange
    attempts = _attempts_after(2)
    # Act
    attempts.check("203.0.113.7", NOW + timedelta(seconds=2))
    # Assert: no error raised


@pytest.mark.parametrize("failures", [3, 4])
def test_failures_on_and_above_the_limit_are_refused(failures: int) -> None:
    # Arrange
    attempts = _attempts_after(failures)
    # Act
    with pytest.raises(RateLimitError) as refused:
        attempts.check("203.0.113.7", NOW + timedelta(seconds=10))
    # Assert
    assert (refused.value.code, refused.value.retry_after) == (Failure.RATE_LIMITED, 890)


def test_another_address_is_not_limited() -> None:
    # Arrange
    attempts = _attempts_after(3)
    # Act
    attempts.check("198.51.100.2", NOW + timedelta(seconds=10))
    # Assert: no error raised


def test_the_limit_lifts_once_the_window_has_passed() -> None:
    # Arrange
    attempts = _attempts_after(3)
    # Act
    attempts.check("203.0.113.7", NOW + WINDOW)
    # Assert: no error raised
