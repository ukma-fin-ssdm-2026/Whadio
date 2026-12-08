import asyncio
import logging
from collections.abc import Callable

import httpx2
import pytest

from .instance import ContractCheck, HttpInstance, InstanceUnavailableError

type _Handler = Callable[[httpx2.Request], httpx2.Response]

_OWN = "own-contracts"


class _Instance:
    url: str = "https://whadio.test/"

    def __init__(self, *answers: str | None) -> None:
        self._answers: list[str | None] = list(answers)

    async def job_contracts(self) -> str:
        answer = self._answers.pop(0)
        if answer is None:
            raise InstanceUnavailableError("ConnectError")
        return answer


def _answering(status: int) -> _Handler:
    def handle(request: httpx2.Request) -> httpx2.Response:
        if request.url.path != "/base/api/v1/instance":
            return httpx2.Response(404)
        return httpx2.Response(status, json={"job_contracts": "abc"})

    return handle


def _redirecting(request: httpx2.Request) -> httpx2.Response:
    if request.url.path == "/base/moved":
        return httpx2.Response(200, json={"job_contracts": "abc"})
    return httpx2.Response(302, headers={"location": "/base/moved"})


def _unreachable(request: httpx2.Request) -> httpx2.Response:
    raise httpx2.ConnectError("refused", request=request)


def _shapeless(_request: httpx2.Request) -> httpx2.Response:
    return httpx2.Response(200, json={"registration_mode": "invite-only"})


def _read(handler: _Handler) -> str:
    async def read() -> str:
        transport = httpx2.MockTransport(handler)
        async with httpx2.AsyncClient(
            transport=transport, base_url="https://whadio.test/base/", follow_redirects=True
        ) as client:
            return await HttpInstance(client).job_contracts()

    return asyncio.run(read())


def _decisions(*answers: str | None) -> list[bool]:
    check = ContractCheck(_Instance(*answers), _OWN)

    async def decide() -> list[bool]:
        return [await check.allows(0) for _ in answers]

    return asyncio.run(decide())


def test_instance_answers_with_its_job_contracts() -> None:
    # Act
    contracts = _read(_answering(200))

    # Assert
    assert contracts == "abc"


@pytest.mark.parametrize(
    "handler",
    [
        _redirecting,
        _answering(503),
        _unreachable,
        _shapeless,
    ],
    ids=["redirect", "server-error", "unreachable", "no-contracts"],
)
def test_instance_that_does_not_answer_with_contracts_is_unavailable(handler: _Handler) -> None:
    # Act / Assert
    with pytest.raises(InstanceUnavailableError):
        _read(handler)


@pytest.mark.parametrize(
    ("answers", "expected"),
    [
        ((_OWN,), [True]),
        (("other-contracts",), [False]),
        ((None,), [False]),
        ((_OWN, None), [True, True]),
        (("other-contracts", None), [False, False]),
        ((_OWN, "other-contracts"), [True, False]),
    ],
    ids=[
        "match",
        "mismatch",
        "unreachable-before-any-answer",
        "unreachable-after-a-match",
        "unreachable-after-a-mismatch",
        "contracts-changed",
    ],
)
def test_worker_consumes_only_while_the_contracts_match(
    answers: tuple[str | None, ...], expected: list[bool]
) -> None:
    # Act
    decisions = _decisions(*answers)

    # Assert
    assert decisions == expected


def test_mismatch_is_logged_once_while_it_lasts(caplog: pytest.LogCaptureFixture) -> None:
    # Act
    with caplog.at_level(logging.INFO, logger="whadio.workers.supervision.instance"):
        _decisions("other-contracts", "other-contracts", _OWN)

    # Assert
    assert [record.levelno for record in caplog.records] == [logging.ERROR, logging.INFO]
