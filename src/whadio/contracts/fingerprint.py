import hashlib
import json
from collections.abc import Iterable
from typing import Final

from pydantic import BaseModel

from .notes import NotesFailed, NotesReady, NotesRequested
from .queues import ALL_QUEUES, QueueSpec
from .results import JobStarted
from .transcription import TranscriptionFailed, TranscriptionRequested, TranscriptReady

_JOB_MESSAGES: Final[tuple[type[BaseModel], ...]] = (
    TranscriptionRequested,
    NotesRequested,
    JobStarted,
    TranscriptReady,
    TranscriptionFailed,
    NotesReady,
    NotesFailed,
)


def fingerprint(messages: Iterable[type[BaseModel]], queues: Iterable[QueueSpec]) -> str:
    contracts = {
        "messages": [message.model_json_schema() for message in messages],
        "queues": [{"name": queue.name, "arguments": dict(queue.arguments)} for queue in queues],
    }
    canonical = json.dumps(contracts, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()


JOB_CONTRACTS: Final = fingerprint(_JOB_MESSAGES, ALL_QUEUES)
