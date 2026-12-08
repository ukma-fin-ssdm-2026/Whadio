import asyncio
import logging
from collections.abc import Awaitable, Callable, Sequence
from contextlib import suppress
from datetime import timedelta
from typing import Final, Protocol

from aio_pika.exceptions import AMQPError, ChannelInvalidStateError

logger = logging.getLogger(__name__)

_BROKER_ERRORS: Final = (AMQPError, ChannelInvalidStateError, OSError)


class IConsumeCondition(Protocol):
    async def allows(self, others: int, /) -> bool:
        """Whether the worker may consume while `others` other consumers are on its queue."""
        ...


class Standby:
    async def allows(self, others: int, /) -> bool:
        return others == 0


class IConsumer(Protocol):
    @property
    def queue(self) -> str: ...

    @property
    def consuming(self) -> bool: ...

    @property
    def holding(self) -> bool:
        """Whether jobs delivered to the worker are not settled yet."""
        ...

    async def count(self) -> int:
        """The consumers on the queue, this worker's own included."""
        ...

    async def start(self) -> None: ...

    async def stop(self) -> None:
        """End new deliveries; the jobs already delivered stay with the worker until settled."""
        ...


class ConsumeError(Exception):
    pass


class ConsumeGate:
    def __init__(
        self,
        consumer: IConsumer,
        conditions: Sequence[IConsumeCondition],
        *,
        deadline: timedelta,
    ) -> None:
        self._consumer: IConsumer = consumer
        self._conditions: Sequence[IConsumeCondition] = conditions
        self._deadline: timedelta = deadline
        self._announced: bool | None = None
        self._change: asyncio.Task[None] | None = None
        # A job that fails validation settles the gate between two of its checks.
        self._lock: asyncio.Lock = asyncio.Lock()

    @property
    def conditional(self) -> bool:
        return bool(self._conditions)

    async def start_now(self) -> None:
        await self._consumer.start()
        self._announce()

    async def settle(self) -> None:
        async with self._lock:
            change = None if self._changing() else await self._decide()
        if change is not None:
            # Waited for, never cancelled: aiormq closes the channel of a cancelled call, and
            # closing the job channel would return every running job to the queue. A silent
            # link fails the call once the connection's heartbeat finds the link dead.
            await asyncio.wait({change}, timeout=self._deadline.total_seconds())
            self._changing()
        self._announce()

    async def _decide(self) -> asyncio.Task[None] | None:
        consumer = self._consumer
        # RabbitMQ counts a cancelled consumer until the jobs it was given are settled, and its
        # prefetch limit is per consumer: a new one beside it would exceed the worker's concurrency.
        idle = not consumer.consuming and not consumer.holding
        others = await _within(consumer.count(), self._deadline) - (0 if idle else 1)
        allowed = all([await condition.allows(others) for condition in self._conditions])
        if allowed and idle:
            self._change = asyncio.create_task(self._start())
        elif not allowed and consumer.consuming:
            self._change = asyncio.create_task(self._stop())
        return self._change

    def _changing(self) -> bool:
        """Whether a start or stop still runs; raises the error of a start that failed."""
        change = self._change
        if change is None:
            return False
        if not change.done():
            return True
        self._change = None
        if not change.cancelled() and (error := change.exception()) is not None:
            raise error
        return False

    async def _start(self) -> None:
        try:
            await self._consumer.start()
        except Exception as error:
            raise ConsumeError(f"Consuming {self._consumer.queue} failed") from error

    async def _stop(self) -> None:
        try:
            await self._consumer.stop()
        except _BROKER_ERRORS as error:
            logger.warning(
                "Cancelling the consumer of %s failed on %r", self._consumer.queue, error
            )

    def _announce(self) -> None:
        consuming = self._consumer.consuming
        if consuming is not self._announced:
            self._announced = consuming
            logger.info("Consuming %s" if consuming else "Standing by on %s", self._consumer.queue)


async def _within[T](call: Awaitable[T], deadline: timedelta) -> T:
    # Only for calls whose channel may be lost: past the deadline the call is cancelled, which
    # makes aiormq close its channel, and abandoned, as the closing may never be answered.
    task = asyncio.ensure_future(call)
    done, _ = await asyncio.wait({task}, timeout=deadline.total_seconds())
    if task not in done:
        task.cancel()
        raise TimeoutError
    return task.result()


async def open_gate(
    gate: ConsumeGate, interval: timedelta, stop: asyncio.Event, fail: Callable[[], None]
) -> asyncio.Task[None] | None:
    """Consume at once when no condition applies, so a failed consume fails the start; otherwise
    return the task that decides on every check."""
    if gate.conditional:
        return asyncio.create_task(keep_deciding(gate, interval, stop, fail))
    await gate.start_now()
    return None


async def keep_deciding(
    gate: ConsumeGate, interval: timedelta, stop: asyncio.Event, fail: Callable[[], None]
) -> None:
    try:
        while not stop.is_set():
            try:
                await gate.settle()
            except _BROKER_ERRORS as error:
                logger.warning(
                    "Deciding whether to consume failed on %r; deciding again in %s",
                    error,
                    interval,
                )
            with suppress(TimeoutError):
                async with asyncio.timeout(interval.total_seconds()):
                    await stop.wait()
    except Exception:
        logger.exception("Deciding whether to consume failed; stopping the worker")
        fail()
