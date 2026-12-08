from collections.abc import Mapping
from types import MappingProxyType
from typing import ClassVar

import pytest
from pydantic import BaseModel, ConfigDict, Field

from .fingerprint import fingerprint
from .queues import TRANSCRIPTION_REQUESTS, QueueSpec

_ARGUMENTS = TRANSCRIPTION_REQUESTS.arguments


class _Message(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(title="Message")

    job_id: str = Field(description="The job")


class _RetypedMessage(BaseModel):
    model_config: ClassVar[ConfigDict] = ConfigDict(title="Message")

    job_id: int = Field(description="The job")


def _queue(arguments: Mapping[str, str | int], name: str = "jobs") -> QueueSpec:
    return QueueSpec(name, MappingProxyType(dict(arguments)))


def test_fingerprint_does_not_depend_on_the_order_of_queue_arguments() -> None:
    # Arrange
    reversed_arguments = dict(reversed(list(_ARGUMENTS.items())))

    # Act
    fingerprints = {
        fingerprint([_Message], [_queue(arguments)])
        for arguments in (_ARGUMENTS, reversed_arguments)
    }

    # Assert
    assert len(fingerprints) == 1


@pytest.mark.parametrize(
    ("message", "queue"),
    [
        (_RetypedMessage, _queue(_ARGUMENTS)),
        (_Message, _queue({**_ARGUMENTS, "x-delivery-limit": 6})),
        (_Message, _queue(_ARGUMENTS, name="other.jobs")),
    ],
    ids=["message-field", "queue-argument", "queue-name"],
)
def test_fingerprint_changes_with_a_contract(message: type[BaseModel], queue: QueueSpec) -> None:
    # Arrange
    before = fingerprint([_Message], [_queue(_ARGUMENTS)])

    # Act
    after = fingerprint([message], [queue])

    # Assert
    assert after != before
