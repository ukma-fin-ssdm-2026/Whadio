from datetime import UTC, datetime, timedelta

import pytest

from ..shared.errors import Failure, RateLimitError
from .attempts import FailedAttempts

NOW = datetime(2026, 12, 8, 21, 0, tzinfo=UTC)
WINDOW = timedelta(minutes=15)
ADDRESS = "203.0.113.7"


def _attempts_after(failures: int, address: str = ADDRESS) -> FailedAttempts:
    attempts = FailedAttempts(3, WINDOW)
    for second in range(failures):
        attempts.attempt(address, NOW + timedelta(seconds=second))
    return attempts


def test_attempts_below_the_limit_are_let_through() -> None:
    # Arrange
    attempts = _attempts_after(2)
    # Act
    retry_after = attempts.retry_after(ADDRESS, NOW + timedelta(seconds=2))
    # Assert
    assert retry_after is None


def test_an_attempt_on_the_limit_is_refused() -> None:
    # Arrange
    attempts = _attempts_after(3)
    # Act
    with pytest.raises(RateLimitError) as refused:
        attempts.attempt(ADDRESS, NOW + timedelta(seconds=10))
    # Assert
    assert (refused.value.code, refused.value.retry_after) == (Failure.RATE_LIMITED, 890)


def test_refused_attempts_above_the_limit_do_not_extend_the_wait() -> None:
    # Arrange
    attempts = _attempts_after(3)
    for _ in range(5):
        with pytest.raises(RateLimitError):
            attempts.attempt(ADDRESS, NOW + timedelta(seconds=10))
    # Act
    retry_after = attempts.retry_after(ADDRESS, NOW + WINDOW)
    # Assert
    assert retry_after is None


def test_another_address_is_not_limited() -> None:
    # Arrange
    attempts = _attempts_after(3)
    # Act
    retry_after = attempts.retry_after("198.51.100.2", NOW + timedelta(seconds=10))
    # Assert
    assert retry_after is None


def test_the_limit_lifts_once_the_window_has_passed() -> None:
    # Arrange
    attempts = _attempts_after(3)
    # Act
    retry_after = attempts.retry_after(ADDRESS, NOW + WINDOW)
    # Assert
    assert retry_after is None


def test_a_forgiven_attempt_no_longer_counts() -> None:
    # Arrange
    attempts = _attempts_after(3)
    # Act
    attempts.forgive(ADDRESS, NOW + timedelta(seconds=2))
    # Assert
    assert attempts.retry_after(ADDRESS, NOW + timedelta(seconds=10)) is None


def test_an_address_is_forgotten_once_its_attempts_are_forgiven() -> None:
    # Arrange
    attempts = _attempts_after(1)
    # Act
    attempts.forgive(ADDRESS, NOW)
    # Assert
    assert len(attempts) == 0


def test_addresses_whose_attempts_have_expired_are_forgotten() -> None:
    # Arrange
    attempts = FailedAttempts(3, WINDOW)
    for host in range(100):
        attempts.attempt(f"198.51.100.{host}", NOW)
    # Act
    attempts.attempt(ADDRESS, NOW + WINDOW)
    # Assert
    assert len(attempts) == 1


def test_ipv6_addresses_in_one_64_share_the_limit() -> None:
    # Arrange
    attempts = FailedAttempts(3, WINDOW)
    for host in range(3):
        attempts.attempt(f"2001:db8:1:2::{host + 1}", NOW)
    # Act
    retry_after = attempts.retry_after("2001:db8:1:2:ffff::1", NOW)
    # Assert
    assert retry_after == 900


def test_concurrent_attempts_cannot_all_pass_the_limit() -> None:
    # Arrange
    attempts = FailedAttempts(3, WINDOW)
    passed = 0
    # Act
    for _ in range(10):
        try:
            attempts.attempt(ADDRESS, NOW)
        except RateLimitError:
            continue
        passed += 1
    # Assert
    assert passed == 3


def test_an_ipv4_mapped_address_is_counted_as_its_ipv4_address() -> None:
    # Arrange
    attempts = _attempts_after(3, "::ffff:203.0.113.7")
    # Act
    retry_after = attempts.retry_after("::ffff:198.51.100.2", NOW + timedelta(seconds=10))
    # Assert
    assert (retry_after, attempts.retry_after(ADDRESS, NOW + timedelta(seconds=10))) == (None, 890)
