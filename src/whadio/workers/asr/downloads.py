from typing import ClassVar

import httpx2
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

from ...shared.logs import LogLevel, configure_logging
from .settings import AsrSettings
from .slot import build_pipeline


class AsrModelSettings(BaseSettings):
    model_config: ClassVar[SettingsConfigDict] = SettingsConfigDict(
        env_prefix="WHADIO_",
        env_nested_delimiter="__",
        env_file=".env",
        extra="ignore",
        hide_input_in_errors=True,
    )

    log_level: LogLevel = Field(default="INFO", description="Lowest level of logged records")
    asr: AsrSettings = Field(
        default_factory=AsrSettings, description="The models the worker is configured to load"
    )


def download_models() -> None:
    """Fill the Hugging Face cache with every model the ASR worker loads, without the broker."""
    settings = AsrModelSettings.model_validate({})
    configure_logging(settings.log_level)
    # Building the worker's own pipeline loads exactly the models a job needs, VAD included.
    with httpx2.Client() as client:
        build_pipeline(settings.asr, client)
