from dataclasses import dataclass
from typing import Protocol

from ...contracts.notes import NotesProvider
from .prompt import Prompt


@dataclass(frozen=True, slots=True)
class Completion:
    text: str
    model_name: str


class ModelUnavailableError(Exception):
    pass


class IChatModel(Protocol):
    """A language model behind a provider's API.

    `complete` raises `NotesError` with the provider failure as its reason. `check_available`
    raises `ModelUnavailableError` when the provider cannot serve the model at all.
    """

    @property
    def provider(self) -> NotesProvider: ...

    async def check_available(self) -> None: ...

    async def complete(self, prompt: Prompt) -> Completion: ...
