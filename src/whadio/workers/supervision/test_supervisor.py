import asyncio
import sys
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager, suppress
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import Final
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import pytest
from aio_pika.abc import (
    AbstractChannel,
    AbstractIncomingMessage,
    AbstractQueue,
    AbstractRobustConnection,
)
from pydantic import HttpUrl

from ...contracts.common import JobKind, Transcript
from ...contracts.fingerprint import JOB_CONTRACTS
from ...contracts.queues import PROCESSING_RESULTS, TRANSCRIPTION_REQUESTS, QueueSpec
from ...contracts.transcription import (
    AudioLink,
    TranscriptionFailed,
    TranscriptionFailure,
    TranscriptionRequested,
    TranscriptReady,
)
from ...shared.broker import BrokerSettings, MessagePublisher, connect, declare_queue
from .gate import ConsumeGate, Standby
from .instance import ContractCheck
from .jobs import IResultMessage, RunFailure, WorkerSpec
from .supervisor import (
    ConsumerOptions,
    JobConsumer,
    JobSupervisor,
    PublishRetry,
    SupervisorPolicy,
    WorkerFailedError,
    serve_jobs,
    stop_consuming,
)

type _Result = TranscriptReady | TranscriptionFailed

_AT = datetime(2026, 10, 9, 18, tzinfo=UTC)
_JOB = TranscriptionRequested(
    job_id=uuid4(),
    meeting_id=uuid4(),
    audio=AudioLink(url=HttpUrl("http://localhost:8333/recordings/a"), expires_at=_AT),
    language="uk",
    glossary=(),
)
_READY = TranscriptReady(
    job_id=_JOB.job_id,
    meeting_id=_JOB.meeting_id,
    finished_at=_AT,
    model_name="echo",
    duration_seconds=0,
    transcript=Transcript(language="uk", speakers=(), segments=()),
)


def _failed(job: TranscriptionRequested, _failure: RunFailure) -> _Result:
    return TranscriptionFailed(
        job_id=job.job_id,
        meeting_id=job.meeting_id,
        finished_at=_AT,
        reason=TranscriptionFailure.INTERNAL_ERROR,
    )


_SPEC = WorkerSpec(
    name="test-supervisor",
    queue=TRANSCRIPTION_REQUESTS,
    kind=JobKind.TRANSCRIPTION,
    job_type=TranscriptionRequested,
    failure_result=_failed,
)
_OPTIONS = ConsumerOptions(
    concurrency=1, consumer_timeout=timedelta(minutes=1), shutdown_grace=timedelta(seconds=1)
)
_RETRY = PublishRetry(first=timedelta(milliseconds=1), longest=timedelta(milliseconds=4))
_POLICY = SupervisorPolicy(retry=_RETRY)
_WEB = "whadio-web"


class _Journal:
    def __init__(self) -> None:
        self.events: list[str] = []


class _Delivery:
    def __init__(self, body: bytes, journal: _Journal, user_id: str | None = _WEB) -> None:
        self.body: bytes = body
        self.user_id: str | None = user_id
        self._journal: _Journal = journal

    async def ack(self) -> None:
        self._journal.events.append("ack")

    async def nack(self, *, requeue: bool = True) -> None:
        self._journal.events.append(f"nack requeue={requeue}")

    async def reject(self, *, requeue: bool = False) -> None:
        self._journal.events.append(f"reject requeue={requeue}")


class _Publisher:
    """Times out the first `unconfirmed` publishes of `lost` results (any when None), as a broker
    that loses its confirmations, and keeps the ID of every attempt by result type."""

    def __init__(self, journal: _Journal, unconfirmed: int = 0, lost: str | None = None) -> None:
        self._journal: _Journal = journal
        self._unconfirmed: int = unconfirmed
        self._lost: str | None = lost
        self.result_ids: dict[str, list[UUID]] = {}

    async def publish(self, result: IResultMessage, result_id: UUID) -> None:
        self.result_ids.setdefault(result.type, []).append(result_id)
        if self._unconfirmed and self._lost in (None, result.type):
            self._unconfirmed -= 1
            raise TimeoutError
        self._journal.events.append(f"publish {result.type}")


class _Runner:
    def __init__(
        self, *, blocks: bool = False, fails: bool = False, fails_to_start: bool = False
    ) -> None:
        self._blocks: bool = blocks
        self._fails: bool = fails
        self._fails_to_start: bool = fails_to_start
        self.stopped: bool = False

    async def start(self) -> None:
        if self._fails_to_start:
            raise RuntimeError("the models cannot load")

    async def run(self, _job: TranscriptionRequested) -> _Result:
        if self._fails:
            raise RuntimeError("the worker process cannot start")
        if self._blocks:
            await asyncio.Event().wait()
        return _READY

    async def stop(self) -> None:
        self.stopped = True


def _supervise(
    body: bytes, runner: _Runner, policy: SupervisorPolicy = _POLICY, user_id: str | None = _WEB
) -> list[str]:
    journal = _Journal()
    supervisor = JobSupervisor(_SPEC, runner, _Publisher(journal), policy=policy, now=lambda: _AT)
    asyncio.run(supervisor.handle(_Delivery(body, journal, user_id)))
    return journal.events


def _rechecked(*, matches: bool) -> SupervisorPolicy:
    async def recheck() -> bool:
        return matches

    return SupervisorPolicy(retry=_RETRY, recheck=recheck)


async def _shut_down_during(body: bytes) -> list[str]:
    journal = _Journal()
    supervisor = JobSupervisor(
        _SPEC, _Runner(blocks=True), _Publisher(journal), policy=_POLICY, now=lambda: _AT
    )
    task = asyncio.create_task(supervisor.handle(_Delivery(body, journal)))
    await asyncio.sleep(0.01)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    return journal.events


def _supervise_past_lost_confirmations(
    unconfirmed: int, lost: str | None = None
) -> tuple[list[str], dict[str, list[UUID]]]:
    journal = _Journal()
    publisher = _Publisher(journal, unconfirmed, lost)
    supervisor = JobSupervisor(_SPEC, _Runner(), publisher, policy=_POLICY, now=lambda: _AT)
    asyncio.run(supervisor.handle(_Delivery(_JOB.model_dump_json().encode(), journal)))
    return journal.events, publisher.result_ids


async def _shut_down_while_confirmations_are_lost() -> list[str]:
    journal = _Journal()
    publisher = _Publisher(journal, unconfirmed=sys.maxsize)
    supervisor = JobSupervisor(_SPEC, _Runner(), publisher, policy=_POLICY, now=lambda: _AT)
    delivery = _Delivery(_JOB.model_dump_json().encode(), journal)
    task = asyncio.create_task(supervisor.handle(delivery))
    await asyncio.sleep(0.01)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    return journal.events


def _isolated_spec() -> WorkerSpec[TranscriptionRequested, _Result]:
    suffix = uuid4().hex
    return replace(
        _SPEC,
        queue=QueueSpec(f"test.supervisor.{suffix}", TRANSCRIPTION_REQUESTS.arguments),
        results=QueueSpec(f"test.results.{suffix}", PROCESSING_RESULTS.arguments),
    )


async def _publish_job(
    channel: AbstractChannel,
    broker: BrokerSettings,
    spec: WorkerSpec[TranscriptionRequested, _Result],
    job: TranscriptionRequested = _JOB,
) -> None:
    await MessagePublisher(channel, broker.user, timeout=broker.timeout).publish(
        spec.queue.name,
        job.model_dump_json().encode(),
        message_id=uuid4(),
        message_type=job.type,
        correlation_id=str(job.job_id),
    )


async def _first_message(queue: AbstractQueue) -> AbstractIncomingMessage:
    async with queue.iterator() as messages:
        async for message in messages:
            await message.ack()
            return message
    raise AssertionError(f"{queue.name} closed without a message")


async def _serve_a_job_that_fails(broker: BrokerSettings) -> tuple[BaseException | None, bool]:
    spec = _isolated_spec()
    async with await connect(broker, name="supervisor-test") as connection:
        channel = await connection.channel()
        jobs = await declare_queue(channel, spec.queue.name, spec.queue.arguments)
        results = await declare_queue(channel, spec.results.name, spec.results.arguments)
        try:
            await _publish_job(channel, broker, spec)
            worker = serve_jobs(spec, _Runner(fails=True), broker, _OPTIONS, asyncio.Event())
            async with asyncio.timeout(30):
                (error,) = await asyncio.gather(worker, return_exceptions=True)
                returned = await _first_message(jobs)
        finally:
            await jobs.delete(if_unused=False, if_empty=False)
            await results.delete(if_unused=False, if_empty=False)
    return error, returned.redelivered is True


async def _serve_until_the_job_queue_is_deleted(broker: BrokerSettings) -> BaseException | None:
    spec = _isolated_spec()
    worker = asyncio.create_task(
        serve_jobs(spec, _Runner(blocks=True), broker, _OPTIONS, asyncio.Event())
    )
    async with await connect(broker, name="supervisor-test") as connection:
        channel = await connection.channel()
        jobs = await declare_queue(channel, spec.queue.name, spec.queue.arguments)
        results = await declare_queue(channel, spec.results.name, spec.results.arguments)
        try:
            await _publish_job(channel, broker, spec)
            async with asyncio.timeout(30):
                await _first_message(results)
                await jobs.delete(if_unused=False, if_empty=False)
                (error,) = await asyncio.gather(worker, return_exceptions=True)
        finally:
            await results.delete(if_unused=False, if_empty=False)
    return error


async def _serve_until_the_runner_fails_to_start(broker: BrokerSettings, runner: _Runner) -> None:
    spec = _isolated_spec()
    async with await connect(broker, name="supervisor-test") as connection:
        channel = await connection.channel()
        jobs = await declare_queue(channel, spec.queue.name, spec.queue.arguments)
        results = await declare_queue(channel, spec.results.name, spec.results.arguments)
        try:
            worker = serve_jobs(spec, runner, broker, _OPTIONS, asyncio.Event())
            async with asyncio.timeout(30):
                await asyncio.gather(worker, return_exceptions=True)
        finally:
            await jobs.delete(if_unused=False, if_empty=False)
            await results.delete(if_unused=False, if_empty=False)


async def _stopping_ends_when_the_broker_never_answers(*, close_stalls: bool) -> bool:
    connection_closed = asyncio.Event()

    async def never_answers(_tag: str) -> None:
        try:
            await asyncio.Event().wait()
        finally:
            # aiormq queues a Channel.Close behind the frames a blocked broker does not read.
            if close_stalls:
                await connection_closed.wait()

    jobs = Mock(spec=AbstractQueue, cancel=never_answers)
    jobs.name = "jobs"
    stopping = asyncio.create_task(stop_consuming(jobs, "tag", timedelta(milliseconds=10)))
    try:
        done, _ = await asyncio.wait({stopping}, timeout=2)
        if stopping not in done:
            return False
        # A timeout that escaped `stop_consuming` would skip the wait for the running jobs.
        cancelling = await stopping
        connection_closed.set()
        if cancelling is not None:
            await asyncio.gather(cancelling, return_exceptions=True)
        return True
    finally:
        connection_closed.set()
        stopping.cancel()
        await asyncio.gather(stopping, return_exceptions=True)


async def _ignore(_message: AbstractIncomingMessage) -> None:
    pass


async def _probes_after_two_silent_counts() -> tuple[int, int, int]:
    jobs = Mock(spec=AbstractQueue)
    jobs.name = "jobs"
    closes: list[AsyncMock] = []

    async def never_answers(*_args: str, **_kwargs: bool) -> None:
        await asyncio.Event().wait()

    def open_probe() -> Mock:
        underlay = Mock(queue_declare=AsyncMock(side_effect=never_answers))
        closes.append(AsyncMock())
        return Mock(get_underlay_channel=AsyncMock(return_value=underlay), close=closes[-1])

    connection = Mock(spec=AbstractRobustConnection, channel=AsyncMock(side_effect=open_probe))
    consumer = JobConsumer(jobs, _ignore, _OPTIONS, set(), connection)
    gate = ConsumeGate(consumer, (Standby(),), deadline=timedelta(milliseconds=10))
    for _ in range(2):
        with suppress(TimeoutError):
            await gate.settle()
    await asyncio.sleep(0.05)
    return len(closes), sum(close.await_count for close in closes), len(jobs.method_calls)


def test_count_past_its_deadline_replaces_its_probe_channel_and_leaves_the_job_channel() -> None:
    # Act
    outcome = asyncio.run(_probes_after_two_silent_counts())

    # Assert
    assert outcome == (2, 2, 0)


def test_job_is_acknowledged_only_after_its_result_is_published() -> None:
    # Arrange
    body = _JOB.model_dump_json().encode()

    # Act
    events = _supervise(body, _Runner())

    # Assert
    assert events == ["publish job_started", "publish transcript_ready", "ack"]


def test_message_that_is_not_a_valid_job_is_dead_lettered_without_running() -> None:
    # Arrange
    body = b'{"job_id": "not a uuid"}'

    # Act
    events = _supervise(body, _Runner())

    # Assert
    assert events == ["reject requeue=False"]


@pytest.mark.parametrize("user_id", ["whadio-asr", None])
def test_message_the_web_did_not_publish_is_dropped_without_running(user_id: str | None) -> None:
    # Arrange
    policy = SupervisorPolicy(retry=_RETRY, job_publisher=_WEB)

    # Act
    events = _supervise(_JOB.model_dump_json().encode(), _Runner(), policy, user_id)

    # Assert
    assert events == ["ack"]


def test_dropped_message_warning_names_the_sender_and_the_expected_publisher(
    caplog: pytest.LogCaptureFixture,
) -> None:
    # Arrange
    policy = SupervisorPolicy(retry=_RETRY, job_publisher=_WEB)

    # Act
    _supervise(_JOB.model_dump_json().encode(), _Runner(), policy, "whadio-asr")

    # Assert
    assert f"published by 'whadio-asr', not by the web's user '{_WEB}'" in caplog.text


def test_job_the_web_published_runs_when_the_publisher_is_checked() -> None:
    # Arrange
    policy = SupervisorPolicy(retry=_RETRY, job_publisher=_WEB)

    # Act
    events = _supervise(_JOB.model_dump_json().encode(), _Runner(), policy)

    # Assert
    assert events == ["publish job_started", "publish transcript_ready", "ack"]


@pytest.mark.parametrize(
    ("matches", "expected"),
    [(False, ["nack requeue=True"]), (True, ["reject requeue=False"])],
    ids=["contracts-differ", "contracts-match"],
)
def test_message_that_is_not_a_valid_job_returns_to_the_queue_only_when_the_contracts_differ(
    *, matches: bool, expected: list[str]
) -> None:
    # Act
    events = _supervise(b'{"job_id": "not a uuid"}', _Runner(), _rechecked(matches=matches))

    # Assert
    assert events == expected


def test_job_interrupted_by_a_shutdown_goes_back_to_the_queue() -> None:
    # Arrange
    body = _JOB.model_dump_json().encode()

    # Act
    events = asyncio.run(_shut_down_during(body))

    # Assert
    assert events == ["publish job_started", "nack requeue=True"]


def test_job_completes_after_more_lost_confirmations_than_its_delivery_limit() -> None:
    # Arrange
    unconfirmed = int(TRANSCRIPTION_REQUESTS.arguments["x-delivery-limit"]) + 1

    # Act
    events, _ = _supervise_past_lost_confirmations(unconfirmed)

    # Assert
    assert events == ["publish job_started", "publish transcript_ready", "ack"]


def test_job_is_acknowledged_only_after_a_final_result_with_lost_confirmations() -> None:
    # Arrange
    unconfirmed = int(TRANSCRIPTION_REQUESTS.arguments["x-delivery-limit"]) + 1

    # Act
    events, _ = _supervise_past_lost_confirmations(unconfirmed, lost="transcript_ready")

    # Assert
    assert events == ["publish job_started", "publish transcript_ready", "ack"]


def test_every_resend_of_a_result_keeps_its_id() -> None:
    # Act
    _, result_ids = _supervise_past_lost_confirmations(3, lost="transcript_ready")

    # Assert
    sent = result_ids["transcript_ready"]
    assert sent == [sent[0]] * 4


def test_shutdown_while_confirmations_are_lost_returns_the_job_to_the_queue() -> None:
    # Act
    events = asyncio.run(_shut_down_while_confirmations_are_lost())

    # Assert
    assert events == ["nack requeue=True"]


def test_stopping_the_consumer_ends_when_the_broker_never_answers() -> None:
    # Act
    ended = asyncio.run(_stopping_ends_when_the_broker_never_answers(close_stalls=False))

    # Assert
    assert ended


def test_stopping_the_consumer_ends_when_closing_its_channel_stalls_too() -> None:
    # Act
    ended = asyncio.run(_stopping_ends_when_the_broker_never_answers(close_stalls=True))

    # Assert
    assert ended


@pytest.mark.slow
def test_worker_stops_with_an_error_when_handling_a_job_fails(
    rabbitmq_settings: BrokerSettings,
) -> None:
    # Act
    error, _ = asyncio.run(_serve_a_job_that_fails(rabbitmq_settings))

    # Assert
    assert isinstance(error, WorkerFailedError)


@pytest.mark.slow
def test_job_whose_handling_failed_goes_back_to_the_queue(
    rabbitmq_settings: BrokerSettings,
) -> None:
    # Act
    _, redelivered = asyncio.run(_serve_a_job_that_fails(rabbitmq_settings))

    # Assert
    assert redelivered


@pytest.mark.slow
def test_worker_stops_with_an_error_when_the_broker_cancels_its_consumer(
    rabbitmq_settings: BrokerSettings,
) -> None:
    # Act
    error = asyncio.run(_serve_until_the_job_queue_is_deleted(rabbitmq_settings))

    # Assert
    assert isinstance(error, WorkerFailedError)


@pytest.mark.slow
def test_worker_stops_its_runner_when_the_runner_fails_to_start(
    rabbitmq_settings: BrokerSettings,
) -> None:
    # Arrange
    runner = _Runner(fails_to_start=True)

    # Act
    asyncio.run(_serve_until_the_runner_fails_to_start(rabbitmq_settings, runner))

    # Assert
    assert runner.stopped


_CHECK: Final = timedelta(milliseconds=100)


class _Recorder:
    """Reports each job it runs as taken by `name`, and holds it until `release` is set."""

    def __init__(self, name: str, taken: asyncio.Queue[tuple[str, UUID]]) -> None:
        self._name: str = name
        self._taken: asyncio.Queue[tuple[str, UUID]] = taken
        self.started: asyncio.Event = asyncio.Event()
        self.release: asyncio.Event = asyncio.Event()

    async def start(self) -> None:
        self.started.set()

    async def run(self, job: TranscriptionRequested) -> _Result:
        self._taken.put_nowait((self._name, job.job_id))
        await self.release.wait()
        return _READY

    async def stop(self) -> None:
        pass


class _Failover:
    """Workers and another consumer on an isolated queue, with what each of them took."""

    def __init__(
        self,
        broker: BrokerSettings,
        spec: WorkerSpec[TranscriptionRequested, _Result],
        channel: AbstractChannel,
        jobs: AbstractQueue,
    ) -> None:
        self.spec: WorkerSpec[TranscriptionRequested, _Result] = spec
        self._broker: BrokerSettings = broker
        self._channel: AbstractChannel = channel
        self._jobs: AbstractQueue = jobs
        self.taken: asyncio.Queue[tuple[str, UUID]] = asyncio.Queue()
        self._workers: list[tuple[asyncio.Event, asyncio.Task[None]]] = []

    def start(self, name: str, options: ConsumerOptions, *, held: bool = False) -> _Recorder:
        runner = _Recorder(name, self.taken)
        if not held:
            runner.release.set()
        stop = asyncio.Event()
        task = asyncio.create_task(serve_jobs(self.spec, runner, self._broker, options, stop))
        self._workers.append((stop, task))
        return runner

    async def stop_all(self) -> None:
        for stop, task in self._workers:
            stop.set()
            await task
        self._workers.clear()

    async def consumers(self) -> int:
        declared = await self._jobs.declare()
        return declared.consumer_count or 0

    async def ready(self) -> int:
        declared = await self._jobs.declare()
        return declared.message_count or 0

    async def until(self, measure: Callable[[], Awaitable[int]], count: int) -> None:
        for _ in range(500):
            if await measure() == count:
                return
            await asyncio.sleep(0.02)
        raise AssertionError(f"{self.spec.queue.name} never reached {count}")

    async def until_consumers(self, count: int) -> None:
        await self.until(self.consumers, count)

    async def publish(self) -> UUID:
        job = _JOB.model_copy(update={"job_id": uuid4()})
        await _publish_job(self._channel, self._broker, self.spec, job)
        return job.job_id

    async def publish_invalid(self) -> None:
        publisher = MessagePublisher(self._channel, self._broker.user, timeout=self._broker.timeout)
        await publisher.publish(
            self.spec.queue.name,
            b'{"job_id": "not a uuid"}',
            message_id=uuid4(),
            message_type=_JOB.type,
            correlation_id="invalid",
        )

    async def next_taken(self) -> tuple[str, UUID]:
        async with asyncio.timeout(20 * _CHECK.total_seconds()):
            return await self.taken.get()

    @asynccontextmanager
    async def other_consumer(self) -> AsyncGenerator[None]:
        async def take(message: AbstractIncomingMessage) -> None:
            job = TranscriptionRequested.model_validate_json(message.body)
            self.taken.put_nowait(("other", job.job_id))
            await message.ack()

        async with await connect(self._broker, name="other-consumer-test") as connection:
            channel = await connection.channel()
            jobs = await declare_queue(channel, self.spec.queue.name, self.spec.queue.arguments)
            await jobs.consume(take)
            yield


@asynccontextmanager
async def _failover(broker: BrokerSettings) -> AsyncGenerator[_Failover]:
    async with await connect(broker, name="failover-test") as connection:
        channel = await connection.channel()
        spec = _isolated_spec()
        jobs = await declare_queue(channel, spec.queue.name, spec.queue.arguments)
        results = await declare_queue(channel, spec.results.name, spec.results.arguments)
        failover = _Failover(broker, spec, channel, jobs)
        try:
            yield failover
        finally:
            await failover.stop_all()
            await jobs.delete(if_unused=False, if_empty=False)
            await results.delete(if_unused=False, if_empty=False)


_STANDBY: Final = replace(_OPTIONS, standby=True, check_interval=_CHECK)


async def _takers_of_jobs_beside_a_higher_priority_worker(broker: BrokerSettings) -> list[str]:
    async with _failover(broker) as failover:
        options = replace(_OPTIONS, concurrency=3, check_interval=_CHECK)
        low = failover.start("low", options, held=True)
        high = failover.start("high", replace(options, priority=10), held=True)
        await failover.until_consumers(2)
        for _ in range(3):
            await failover.publish()
        takers = [(await failover.next_taken())[0] for _ in range(3)]
        low.release.set()
        high.release.set()
    return takers


async def _consumers_beside_a_standby_worker(broker: BrokerSettings) -> int:
    async with _failover(broker) as failover, failover.other_consumer():
        await failover.start("standby", _STANDBY).started.wait()
        await asyncio.sleep(3 * _CHECK.total_seconds())
        return await failover.consumers()


async def _taker_after_the_other_consumer_leaves(broker: BrokerSettings) -> str:
    async with _failover(broker) as failover:
        async with failover.other_consumer():
            await failover.start("standby", _STANDBY).started.wait()
            await asyncio.sleep(3 * _CHECK.total_seconds())
        await failover.publish()
        taker, _ = await failover.next_taken()
    return taker


async def _taker_after_the_other_consumer_returns(broker: BrokerSettings) -> str:
    async with _failover(broker) as failover:
        failover.start("standby", _STANDBY)
        await failover.until_consumers(1)
        async with failover.other_consumer():
            await failover.until_consumers(1)
            await failover.publish()
            taker, _ = await failover.next_taken()
    return taker


async def _jobs_taken_while_a_standby_worker_finishes_one(
    broker: BrokerSettings,
) -> tuple[list[tuple[str, UUID]], list[tuple[str, UUID]]]:
    async with _failover(broker) as failover:
        standby = failover.start("standby", _STANDBY, held=True)
        await failover.until_consumers(1)
        expected = [("standby", await failover.publish())]
        taken = [await failover.next_taken()]
        async with failover.other_consumer():
            await asyncio.sleep(3 * _CHECK.total_seconds())
            expected.append(("other", await failover.publish()))
            taken.append(await failover.next_taken())
            standby.release.set()
            await failover.until_consumers(1)
            await failover.stop_all()
            expected.append(("other", await failover.publish()))
            taken.append(await failover.next_taken())
    return taken, expected


@pytest.mark.slow
def test_idle_worker_with_the_higher_priority_takes_every_job(
    rabbitmq_settings: BrokerSettings,
) -> None:
    # Act
    takers = asyncio.run(_takers_of_jobs_beside_a_higher_priority_worker(rabbitmq_settings))

    # Assert
    assert takers == ["high"] * 3


@pytest.mark.slow
def test_standby_worker_does_not_consume_while_another_consumer_is_connected(
    rabbitmq_settings: BrokerSettings,
) -> None:
    # Act
    consumers = asyncio.run(_consumers_beside_a_standby_worker(rabbitmq_settings))

    # Assert
    assert consumers == 1


@pytest.mark.slow
def test_standby_worker_takes_the_waiting_job_once_the_other_consumer_leaves(
    rabbitmq_settings: BrokerSettings,
) -> None:
    # Act
    taker = asyncio.run(_taker_after_the_other_consumer_leaves(rabbitmq_settings))

    # Assert
    assert taker == "standby"


@pytest.mark.slow
def test_standby_worker_hands_the_next_job_to_a_returning_consumer(
    rabbitmq_settings: BrokerSettings,
) -> None:
    # Act
    taker = asyncio.run(_taker_after_the_other_consumer_returns(rabbitmq_settings))

    # Assert
    assert taker == "other"


@pytest.mark.slow
def test_standby_worker_finishes_and_acknowledges_the_job_it_holds_when_it_stands_by(
    rabbitmq_settings: BrokerSettings,
) -> None:
    # Act
    taken, expected = asyncio.run(
        _jobs_taken_while_a_standby_worker_finishes_one(rabbitmq_settings)
    )

    # Assert
    assert taken == expected


class _Instance:
    url: str = "https://whadio.test/"

    def __init__(self) -> None:
        self.contracts: str = JOB_CONTRACTS

    async def job_contracts(self) -> str:
        return self.contracts


async def _forged_job_outcome(broker: BrokerSettings) -> tuple[bool, int]:
    async with _failover(broker) as failover:
        failover.start("worker", replace(_OPTIONS, job_publisher="whadio-web"))
        await failover.until_consumers(1)
        await failover.publish()
        await failover.until(failover.ready, 0)
        await failover.stop_all()
        return failover.taken.empty(), await failover.ready()


async def _invalid_job_outcome_after_the_contracts_change(
    broker: BrokerSettings,
) -> tuple[int, int]:
    async with _failover(broker) as failover:
        instance = _Instance()
        contracts = ContractCheck(instance)
        failover.start(
            "worker", replace(_OPTIONS, check_interval=timedelta(minutes=10), contracts=contracts)
        )
        await failover.until_consumers(1)
        instance.contracts = "changed"
        await failover.publish_invalid()
        await failover.until_consumers(0)
        return await failover.consumers(), await failover.ready()


@pytest.mark.slow
def test_worker_drops_a_job_the_web_did_not_publish_without_running_it(
    rabbitmq_settings: BrokerSettings,
) -> None:
    # Act
    outcome = asyncio.run(_forged_job_outcome(rabbitmq_settings))

    # Assert
    assert outcome == (True, 0)


@pytest.mark.slow
def test_worker_stops_consuming_and_returns_an_invalid_job_when_the_contracts_changed(
    rabbitmq_settings: BrokerSettings,
) -> None:
    # Act
    outcome = asyncio.run(_invalid_job_outcome_after_the_contracts_change(rabbitmq_settings))

    # Assert
    assert outcome == (0, 1)
