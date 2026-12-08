import asyncio
import logging
from datetime import timedelta

import pytest
from aio_pika.exceptions import ConnectionClosed

from .gate import ConsumeGate, IConsumeCondition, Standby, keep_deciding

_DEADLINE = timedelta(milliseconds=50)


class _Consumer:
    """A queue with `others` consumers besides this worker's, counted as RabbitMQ counts them;
    the first `broken` counts fail, and the first call named in `hangs` never returns."""

    def __init__(
        self,
        others: int,
        *,
        consuming: bool = False,
        holding: bool = False,
        broken: int = 0,
        hangs: tuple[str, ...] = (),
    ) -> None:
        self.queue: str = "jobs"
        self.consuming: bool = consuming
        self.holding: bool = holding
        self.others: int = others
        self.broken: int = broken
        self.hangs: list[str] = list(hangs)
        self.calls: list[str] = []
        self.started: asyncio.Event = asyncio.Event()

    async def _hang_once(self, call: str) -> None:
        if call in self.hangs:
            self.hangs.remove(call)
            await asyncio.Event().wait()

    async def count(self) -> int:
        await asyncio.sleep(0)
        await self._hang_once("count")
        if self.broken:
            self.broken -= 1
            raise ConnectionClosed(320, "CONNECTION_FORCED")
        return self.others + (1 if self.consuming or self.holding else 0)

    async def start(self) -> None:
        await self._hang_once("start")
        self.consuming = True
        self.calls.append("start")
        self.started.set()

    async def stop(self) -> None:
        self.consuming = False
        self.calls.append("stop")


class _Fixed:
    def __init__(self, *, allows: bool = True) -> None:
        self._allows: bool = allows
        self.seen: list[int] = []

    async def allows(self, others: int, /) -> bool:
        self.seen.append(others)
        return self._allows


class _Broken:
    async def allows(self, _others: int, /) -> bool:
        raise ValueError("a bug")


def _settle(consumer: _Consumer, conditions: tuple[IConsumeCondition, ...]) -> list[str]:
    asyncio.run(ConsumeGate(consumer, conditions, deadline=_DEADLINE).settle())
    return consumer.calls


async def _decide_until_started(consumer: _Consumer) -> tuple[bool, bool]:
    stop = asyncio.Event()
    failed: list[bool] = []

    def fail() -> None:
        failed.append(True)
        stop.set()

    gate = ConsumeGate(consumer, (Standby(),), deadline=_DEADLINE)
    deciding = asyncio.create_task(keep_deciding(gate, timedelta(milliseconds=1), stop, fail))
    async with asyncio.timeout(5):
        await consumer.started.wait()
    stop.set()
    await deciding
    return consumer.consuming, bool(failed)


async def _decide_with(condition: IConsumeCondition) -> bool:
    stop = asyncio.Event()
    gate = ConsumeGate(_Consumer(0), (condition,), deadline=_DEADLINE)
    async with asyncio.timeout(5):
        await keep_deciding(gate, timedelta(seconds=10), stop, stop.set)
    return stop.is_set()


@pytest.mark.parametrize(
    ("consuming", "holding", "others", "expected"),
    [
        (False, False, 0, ["start"]),
        (False, False, 1, []),
        (True, True, 0, []),
        (True, True, 1, ["stop"]),
        (False, True, 1, []),
        (False, True, 0, []),
    ],
    ids=[
        "alone",
        "beside-another",
        "own-consumer-only",
        "another-appeared",
        "holding-beside-another",
        "holding-jobs-of-a-cancelled-consumer",
    ],
)
def test_standby_worker_consumes_only_while_alone_and_free_of_earlier_jobs(
    *, consuming: bool, holding: bool, others: int, expected: list[str]
) -> None:
    # Arrange
    consumer = _Consumer(others, consuming=consuming, holding=holding)

    # Act
    calls = _settle(consumer, (Standby(),))

    # Assert
    assert calls == expected


def test_worker_without_conditions_consumes_beside_other_consumers() -> None:
    # Arrange
    consumer = _Consumer(3)

    # Act
    calls = _settle(consumer, ())

    # Assert
    assert calls == ["start"]


def test_worker_does_not_consume_when_one_condition_refuses() -> None:
    # Arrange
    consumer = _Consumer(0)

    # Act
    calls = _settle(consumer, (_Fixed(), _Fixed(allows=False)))

    # Assert
    assert calls == []


def test_conditions_do_not_see_the_workers_own_cancelled_consumer() -> None:
    # Arrange
    consumer = _Consumer(1, holding=True)
    condition = _Fixed()

    # Act
    _settle(consumer, (condition,))

    # Assert
    assert condition.seen == [1]


def test_concurrent_decisions_start_one_consumer() -> None:
    # Arrange
    consumer = _Consumer(0)
    gate = ConsumeGate(consumer, (), deadline=_DEADLINE)

    async def decide_twice() -> None:
        await asyncio.gather(gate.settle(), gate.settle())

    # Act
    asyncio.run(decide_twice())

    # Assert
    assert consumer.calls == ["start"]


def test_decision_waiting_behind_one_the_broker_never_answers_still_runs() -> None:
    # Arrange
    consumer = _Consumer(0, hangs=("count",))
    gate = ConsumeGate(consumer, (), deadline=_DEADLINE)

    async def decide_twice() -> None:
        async with asyncio.timeout(5):
            await asyncio.gather(gate.settle(), gate.settle(), return_exceptions=True)

    # Act
    asyncio.run(decide_twice())

    # Assert
    assert consumer.calls == ["start"]


def test_gate_logs_each_change_of_its_decision_once(caplog: pytest.LogCaptureFixture) -> None:
    # Arrange
    consumer = _Consumer(1)
    gate = ConsumeGate(consumer, (Standby(),), deadline=_DEADLINE)

    async def scenario() -> None:
        await gate.settle()
        await gate.settle()
        consumer.others = 0
        await gate.settle()

    # Act
    with caplog.at_level(logging.INFO, logger="whadio.workers.supervision.gate"):
        asyncio.run(scenario())

    # Assert
    assert caplog.messages == ["Standing by on jobs", "Consuming jobs"]


def test_deciding_again_after_a_lost_connection_starts_consuming() -> None:
    # Arrange
    consumer = _Consumer(0, broken=2)

    # Act
    outcome = asyncio.run(_decide_until_started(consumer))

    # Assert
    assert outcome == (True, False)


@pytest.mark.parametrize("call", ["count", "start"])
def test_deciding_goes_on_after_a_broker_call_that_never_returns(call: str) -> None:
    # Arrange
    consumer = _Consumer(0, hangs=(call,))

    # Act
    outcome = asyncio.run(_decide_until_started(consumer))

    # Assert
    assert outcome == (True, False)


def test_unexpected_error_while_deciding_stops_the_worker() -> None:
    # Act
    stopped = asyncio.run(_decide_with(_Broken()))

    # Assert
    assert stopped
