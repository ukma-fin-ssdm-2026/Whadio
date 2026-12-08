from pydantic import BaseModel, Field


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
