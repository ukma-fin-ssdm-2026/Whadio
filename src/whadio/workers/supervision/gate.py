import asyncio
import logging
from collections.abc import Callable, Sequence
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


class ConsumeGate:
    def __init__(self, consumer: IConsumer, conditions: Sequence[IConsumeCondition]) -> None:
        self._consumer: IConsumer = consumer
        self._conditions: Sequence[IConsumeCondition] = conditions
        self._announced: bool | None = None
        # A job that fails validation settles the gate between two of its checks.
        self._lock: asyncio.Lock = asyncio.Lock()

    async def settle(self) -> None:
        async with self._lock:
            await self._settle()

    async def _settle(self) -> None:
        consumer = self._consumer
        # RabbitMQ counts a cancelled consumer until the jobs it was given are settled, and its
        # prefetch limit is per consumer: a new one beside it would exceed the worker's concurrency.
        idle = not consumer.consuming and not consumer.holding
        others = await consumer.count() - (0 if idle else 1)
        allowed = all([await condition.allows(others) for condition in self._conditions])
        if allowed and idle:
            await consumer.start()
        elif not allowed and consumer.consuming:
            await consumer.stop()
        if consumer.consuming is not self._announced:
            self._announced = consumer.consuming
            logger.info(
                "Consuming %s" if consumer.consuming else "Standing by on %s", consumer.queue
            )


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
