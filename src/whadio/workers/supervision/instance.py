import logging
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from datetime import timedelta
from typing import Final, Literal, Protocol

import httpx2
from pydantic import BaseModel, Field, HttpUrl, ValidationError

from ...contracts.fingerprint import JOB_CONTRACTS

logger = logging.getLogger(__name__)

_TIMEOUT: Final = timedelta(seconds=5)
_INSTANCE_PATH: Final = "api/v1/instance"

type _Outcome = Literal["match", "mismatch", "unreachable"]


class InstanceUnavailableError(Exception):
    pass


class _Instance(BaseModel):
    job_contracts: str = Field(description="Fingerprint of the instance's job contracts")


class IInstance(Protocol):
    @property
    def url(self) -> str: ...

    async def job_contracts(self) -> str:
        """Raises `InstanceUnavailableError` when the instance does not answer with them."""
        ...


class HttpInstance:
    def __init__(self, client: httpx2.AsyncClient) -> None:
        self._client: httpx2.AsyncClient = client

    @property
    def url(self) -> str:
        return str(self._client.base_url)

    async def job_contracts(self) -> str:
        try:
            response = await self._client.get(_INSTANCE_PATH, follow_redirects=False)
            response.raise_for_status()
            return _Instance.model_validate_json(response.content).job_contracts
        except (httpx2.HTTPError, ValidationError) as error:
            raise InstanceUnavailableError(type(error).__name__) from error


class ContractCheck:
    """Allows consuming while the instance's job contracts match the worker's. An instance that
    does not answer keeps the last result, so a worker that never matched does not consume."""

    def __init__(self, instance: IInstance, own: str = JOB_CONTRACTS) -> None:
        self._instance: IInstance = instance
        self._own: str = own
        self.matches: bool = False
        self._outcome: _Outcome | None = None

    async def allows(self, _others: int, /) -> bool:
        url = self._instance.url
        try:
            theirs = await self._instance.job_contracts()
        except InstanceUnavailableError as error:
            if self._changed("unreachable"):
                logger.warning(
                    "Cannot read the job contracts of %s (%s); %s",
                    url,
                    error,
                    "keeping the last result, a match"
                    if self.matches
                    else "not consuming until they match",
                )
            return self.matches
        self.matches = theirs == self._own
        if self._changed("match" if self.matches else "mismatch"):
            if self.matches:
                logger.info("The job contracts match those of %s", url)
            else:
                logger.error(
                    "The job contracts differ from those of %s; not consuming until they match",
                    url,
                )
        return self.matches

    async def confirm(self) -> bool:
        """Read the instance again: True only for a fresh answer that matches. Any other result
        also stops consuming until a later check finds a match."""
        try:
            theirs = await self._instance.job_contracts()
        except InstanceUnavailableError:
            self.matches = False
            return False
        self.matches = theirs == self._own
        return self.matches

    def _changed(self, outcome: _Outcome) -> bool:
        changed = outcome != self._outcome
        self._outcome = outcome
        return changed


@asynccontextmanager
async def contract_check(url: HttpUrl | None) -> AsyncGenerator[ContractCheck | None]:
    if url is None:
        yield None
        return
    async with httpx2.AsyncClient(base_url=str(url), timeout=_TIMEOUT.total_seconds()) as client:
        yield ContractCheck(HttpInstance(client))
