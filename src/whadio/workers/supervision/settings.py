from typing import Annotated

from pydantic import BaseModel, BeforeValidator, Field, HttpUrl


class ConsumerSettings(BaseModel):
    consumer_priority: int = Field(
        default=0,
        description="Priority of the worker's consumer: RabbitMQ gives a job to the idle consumer "
        "with the highest priority",
    )
    standby: bool = Field(
        default=False,
        description="Consume only while no other consumer is on the queue, as the fallback of "
        "another host's workers; at most one standby worker should consume a queue",
    )


def _unset_when_empty(value: str | None) -> str | None:
    return value or None


# Compose passes an unset variable it interpolates, such as ${RABBITMQ_USER:-}, as empty.
JobPublisher = Annotated[
    str | None,
    BeforeValidator(_unset_when_empty),
    Field(
        description="Broker user the web publishes jobs as; a job from any other user is dropped "
        "unprocessed. No check when unset"
    ),
]
InstanceUrl = Annotated[
    HttpUrl | None,
    BeforeValidator(_unset_when_empty),
    Field(
        description="Web instance whose job contracts the worker must match before it consumes, "
        "such as https://whadio.example.com/. No check when unset"
    ),
]
