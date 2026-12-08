import asyncio
import logging
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Protocol
from uuid import UUID, uuid4

from aio_pika.abc import (
    AbstractChannel,
    AbstractIncomingMessage,
    AbstractQueue,
    AbstractRobustChannel,
    AbstractRobustConnection,
)
from aio_pika.exceptions import CONNECTION_EXCEPTIONS
from pydantic import ValidationError

from ...contracts.common import JobMessage
from ...contracts.queues import DEAD_LETTERS
from ...contracts.results import JobStarted
from ...shared.broker import BrokerSettings, MessagePublisher, connect, declare_queue
from .gate import BROKER_ERRORS, ConsumeGate, IConsumeCondition, Standby, open_gate
from .instance import ContractCheck
from .jobs import IJobRunner, IResultMessage, WorkerSpec

logger = logging.getLogger(__name__)


class WorkerFailedError(Exception):
    pass


class IDelivery(Protocol):
    @property
    def body(self) -> bytes: ...

    @property
    def user_id(self) -> str | None: ...

    async def ack(self) -> None: ...

    async def nack(self, *, requeue: bool = True) -> None: ...

    async def reject(self, *, requeue: bool = False) -> None: ...


class IResultPublisher(Protocol):
    async def publish(self, result: IResultMessage, result_id: UUID) -> None: ...


class AmqpResultPublisher:
    def __init__(self, publisher: MessagePublisher, queue: str) -> None:
        self._publisher: MessagePublisher = publisher
        self._queue: str = queue

    async def publish(self, result: IResultMessage, result_id: UUID) -> None:
        await self._publisher.publish(
            self._queue,
            result.model_dump_json().encode(),
            message_id=result_id,
            message_type=result.type,
            correlation_id=str(result.job_id),
        )


@dataclass(frozen=True, slots=True)
class ConsumerOptions:
    concurrency: int
    consumer_timeout: timedelta
    shutdown_grace: timedelta
    priority: int = 0
    standby: bool = False
    check_interval: timedelta = timedelta(seconds=10)
    job_publisher: str | None = None
    contracts: ContractCheck | None = None


class JobConsumer:
    def __init__(
        self,
        jobs: AbstractQueue,
        on_message: Callable[[AbstractIncomingMessage], Awaitable[None]],
        options: ConsumerOptions,
        in_flight: set[asyncio.Task[None]],
        connection: AbstractRobustConnection,
    ) -> None:
        self._jobs: AbstractQueue = jobs
        self._on_message: Callable[[AbstractIncomingMessage], Awaitable[None]] = on_message
        self._options: ConsumerOptions = options
        self._in_flight: set[asyncio.Task[None]] = in_flight
        self._connection: AbstractRobustConnection = connection
        self._probe: AbstractChannel | None = None
        self._closing: set[asyncio.Task[None]] = set()
        self.tag: str | None = None

    @property
    def queue(self) -> str:
        return self._jobs.name

    @property
    def consuming(self) -> bool:
        return self.tag is not None

    @property
    def holding(self) -> bool:
        return bool(self._in_flight)

    async def count(self) -> int:
        # On a channel of its own: a count past its deadline is cancelled, and aiormq then closes
        # the channel, which must not be the one the running jobs arrived on. A passive
        # declare_queue on an aio-pika channel would return its cached queue without asking.
        if self._probe is None:
            self._probe = await self._connection.channel()
        probe = self._probe
        try:
            underlay = await probe.get_underlay_channel()
            declared = await underlay.queue_declare(self.queue, passive=True)
        except BaseException:
            self._probe = None
            closing = asyncio.create_task(_close_quietly(probe))
            self._closing.add(closing)
            closing.add_done_callback(self._closing.discard)
            raise
        return declared.consumer_count or 0

    async def start(self) -> None:
        self.tag = await self._jobs.consume(
            self._on_message,
            arguments={
                # A job may hold its message for as long as its timeout allows; past the consumer
                # timeout RabbitMQ would hand the message to another worker while this one runs.
                "x-consumer-timeout": int(self._options.consumer_timeout.total_seconds() * 1000),
                "x-priority": self._options.priority,
            },
        )

    async def stop(self) -> None:
        # Cleared before the call, as aio-pika forgets the consumer before it asks the broker: a
        # reconnect does not restore it even when the call fails.
        tag, self.tag = self.tag, None
        if tag is not None:
            await self._jobs.cancel(tag)


async def _close_quietly(channel: AbstractChannel) -> None:
    with suppress(*CONNECTION_EXCEPTIONS):
        await channel.close()


@dataclass(frozen=True, slots=True)
class PublishRetry:
    first: timedelta = timedelta(seconds=1)
    longest: timedelta = timedelta(seconds=30)


@dataclass(frozen=True, slots=True)
class SupervisorPolicy:
    """Jobs run only when `job_publisher`, if set, published them. A delivery that is not a valid
    job is dead-lettered, unless `recheck` returns False: the job contracts changed, the worker
    stopped consuming, and the delivery goes back to the queue."""

    retry: PublishRetry = field(default_factory=PublishRetry)
    job_publisher: str | None = None
    recheck: Callable[[], Awaitable[bool]] | None = None


def _utc_now() -> datetime:
    return datetime.now(UTC)


class JobSupervisor[J: JobMessage, R: IResultMessage]:
    def __init__(
        self,
        spec: WorkerSpec[J, R],
        runner: IJobRunner[J, R],
        publisher: IResultPublisher,
        *,
        policy: SupervisorPolicy,
        now: Callable[[], datetime] = _utc_now,
    ) -> None:
        self._spec: WorkerSpec[J, R] = spec
        self._runner: IJobRunner[J, R] = runner
        self._publisher: IResultPublisher = publisher
        self._policy: SupervisorPolicy = policy
        self._now: Callable[[], datetime] = now

    async def handle(self, delivery: IDelivery) -> None:
        publisher = self._policy.job_publisher
        if publisher is not None and delivery.user_id != publisher:
            # Acknowledged, not rejected: a dead letter would carry the forged job to the web.
            logger.warning(
                "Dropped a message from %s published by %r, not by the web's user %r",
                self._spec.queue.name,
                delivery.user_id,
                publisher,
            )
            await delivery.ack()
            return
        try:
            job = self._spec.job_type.model_validate_json(delivery.body)
        except ValidationError as error:
            recheck = self._policy.recheck
            if recheck is not None and not await recheck():
                logger.warning(
                    "Returned a message from %s that is not a valid job, as the job contracts "
                    "differ from the web's (%d problems)",
                    self._spec.queue.name,
                    error.error_count(),
                )
                await delivery.nack(requeue=True)
                return
            logger.warning(
                "Rejected a message from %s that is not a valid job (%d problems)",
                self._spec.queue.name,
                error.error_count(),
            )
            await delivery.reject(requeue=False)
            return
        try:
            started = JobStarted(
                job_id=job.job_id,
                meeting_id=job.meeting_id,
                kind=self._spec.kind,
                started_at=self._now(),
            )
            await self._publish_until_confirmed(started)
            result = await self._runner.run(job)
            await self._publish_until_confirmed(result)
        except asyncio.CancelledError:
            await delivery.nack(requeue=True)
            raise
        await delivery.ack()

    async def _publish_until_confirmed(self, message: IResultMessage) -> None:
        # The job is fine when only the broker's confirmation is late: failing here would return
        # the delivery and spend its delivery limit. The job stays unsettled meanwhile, so the
        # consumer timeout or a shutdown still ends the wait. Every resend keeps the ID, so
        # Processing drops a copy it applied even after the job has moved on to a newer attempt.
        result_id = uuid4()
        delay = self._policy.retry.first
        while True:
            try:
                await self._publisher.publish(message, result_id)
            except TimeoutError:
                logger.warning(
                    "RabbitMQ did not confirm %s for job %s; retrying in %s",
                    message.type,
                    message.job_id,
                    delay,
                )
            else:
                return
            await asyncio.sleep(delay.total_seconds())
            delay = min(delay * 2, self._policy.retry.longest)


async def serve_jobs[J: JobMessage, R: IResultMessage](
    spec: WorkerSpec[J, R],
    runner: IJobRunner[J, R],
    broker: BrokerSettings,
    options: ConsumerOptions,
    stop: asyncio.Event,
) -> None:
    connection = await connect(broker, name=spec.name)
    async with connection:
        channel = await connection.channel()
        await channel.set_qos(prefetch_count=options.concurrency)
        # Not the results queue: the web declares it, and declaring it would need read on it.
        await declare_queue(channel, DEAD_LETTERS.name, DEAD_LETTERS.arguments)
        jobs = await declare_queue(channel, spec.queue.name, spec.queue.arguments)
        publisher = AmqpResultPublisher(
            MessagePublisher(channel, broker.user, timeout=broker.timeout), spec.results.name
        )
        in_flight: set[asyncio.Task[None]] = set()
        failed = asyncio.Event()

        def fail() -> None:
            failed.set()
            stop.set()

        async def on_message(message: AbstractIncomingMessage) -> None:
            task = asyncio.create_task(_handle(supervisor, message, fail))
            in_flight.add(task)
            task.add_done_callback(in_flight.discard)

        def on_consumer_cancelled() -> None:
            logger.error("RabbitMQ cancelled the consumer of %s", spec.queue.name)
            fail()

        await _watch_consumer_cancel(channel, on_consumer_cancelled)
        consumer = JobConsumer(jobs, on_message, options, in_flight, connection)
        gate = _gate(consumer, options, broker.timeout)
        policy = SupervisorPolicy(
            job_publisher=options.job_publisher, recheck=recheck_contracts(gate, options.contracts)
        )
        supervisor = JobSupervisor(spec, runner, publisher, policy=policy)
        deciding: asyncio.Task[None] | None = None
        cancelling: asyncio.Task[None] | None = None
        try:
            await runner.start()
            deciding = await open_gate(gate, options.check_interval, stop, fail)
            await stop.wait()
            await _stop_deciding(deciding, broker.timeout)
            if consumer.tag is not None:
                cancelling = await stop_consuming(jobs, consumer.tag, broker.timeout)
            await _finish(in_flight, options.shutdown_grace)
        finally:
            await runner.stop()
    for leftover in (deciding, cancelling):
        if leftover is not None:
            await _reap(leftover, broker.timeout)
    if failed.is_set():
        raise WorkerFailedError(f"{spec.name} stopped after a failure; the log has its cause")


def _gate(consumer: JobConsumer, options: ConsumerOptions, deadline: timedelta) -> ConsumeGate:
    conditions: list[IConsumeCondition] = [Standby()] if options.standby else []
    if options.contracts is not None:
        conditions.append(options.contracts)
    return ConsumeGate(consumer, conditions, deadline=deadline)


def recheck_contracts(
    gate: ConsumeGate, contracts: ContractCheck | None
) -> Callable[[], Awaitable[bool]] | None:
    if contracts is None:
        return None

    async def recheck() -> bool:
        if await contracts.confirm():
            return True
        # Standing by first: a requeued job does not count towards the delivery limit, so it
        # would otherwise come straight back to this consumer.
        try:
            await gate.settle()
        except BROKER_ERRORS as error:
            logger.warning("Standing by after a job that is not valid failed on %r", error)
        return False

    return recheck


async def _stop_deciding(deciding: asyncio.Task[None] | None, deadline: timedelta) -> None:
    if deciding is None:
        return
    # A decision that RabbitMQ leaves unanswered is left to end with the connection, as
    # `stop_consuming` explains.
    done, _ = await asyncio.wait({deciding}, timeout=deadline.total_seconds())
    if deciding not in done:
        deciding.cancel()


async def _watch_consumer_cancel(
    channel: AbstractRobustChannel, on_cancel: Callable[[], None]
) -> None:
    # aio-pika ignores a consumer RabbitMQ cancels (a deleted queue, a consumer timeout), and a
    # reconnect replaces the underlying channel that holds the callback.
    async def register(_channel: AbstractRobustChannel | None, /) -> None:
        underlay = await channel.get_underlay_channel()
        underlay.on_consumer_cancel_callbacks.add(lambda _frame: on_cancel())

    await register(channel)
    channel.reopen_callbacks.add(register)


async def _handle[J: JobMessage, R: IResultMessage](
    supervisor: JobSupervisor[J, R], message: AbstractIncomingMessage, fail: Callable[[], None]
) -> None:
    try:
        await supervisor.handle(message)
    except Exception:
        # Left unsettled, the message returns when the worker's connection closes and the delivery
        # counts towards the limit, so one that keeps failing is dead-lettered; a nack would not.
        logger.exception("Handling a message from the job queue failed; stopping the worker")
        fail()


async def stop_consuming(
    jobs: AbstractQueue, tag: str, deadline: timedelta
) -> asyncio.Task[None] | None:
    """Return the cancellation still running past the deadline, for the caller to reap once the
    connection is closed."""

    # A broker that blocks its publishers stops reading the connection, so the cancellation goes
    # unanswered. aiormq answers a cancelled call by queueing a Channel.Close, which waits behind
    # the same unsent frames, so the call is left to end with the connection rather than awaited.
    # Closing the connection returns the job, so the worker carries on towards that.
    async def cancel() -> None:
        await jobs.cancel(tag)

    cancelling = asyncio.create_task(cancel())
    done, _ = await asyncio.wait({cancelling}, timeout=deadline.total_seconds())
    if cancelling in done:
        await cancelling
        return None
    logger.warning("RabbitMQ did not answer the cancelling of the consumer of %s", jobs.name)
    cancelling.cancel()
    return cancelling


async def _reap(task: asyncio.Task[None], deadline: timedelta) -> None:
    done, _ = await asyncio.wait({task}, timeout=deadline.total_seconds())
    if task in done:
        await asyncio.gather(task, return_exceptions=True)
    else:
        logger.warning("A call to RabbitMQ outlasted the closed connection; leaving it")


async def _finish(in_flight: set[asyncio.Task[None]], grace: timedelta) -> None:
    if not in_flight:
        return
    logger.info("Waiting up to %s for %d running jobs", grace, len(in_flight))
    _, pending = await asyncio.wait(in_flight, timeout=grace.total_seconds())
    for task in pending:
        task.cancel()
    await asyncio.gather(*pending, return_exceptions=True)
