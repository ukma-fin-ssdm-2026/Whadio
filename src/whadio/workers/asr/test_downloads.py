from pathlib import Path

import httpx2
import pytest

from . import downloads
from .recognition import RecognizerKind
from .settings import AsrSettings


@pytest.fixture
def loaded(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> list[AsrSettings]:
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("WHADIO_BROKER__URL", raising=False)
    calls: list[AsrSettings] = []

    def build_pipeline(settings: AsrSettings, client: httpx2.Client) -> None:
        del client
        calls.append(settings)

    monkeypatch.setattr(downloads, "build_pipeline", build_pipeline)
    return calls


def test_download_needs_no_broker_settings(loaded: list[AsrSettings]) -> None:
    # Act
    downloads.download_models()

    # Assert
    assert len(loaded) == 1


def test_download_loads_the_configured_recognizer(
    loaded: list[AsrSettings], monkeypatch: pytest.MonkeyPatch
) -> None:
    # Arrange
    monkeypatch.setenv("WHADIO_ASR__RECOGNIZER", "whisper")

    # Act
    downloads.download_models()

    # Assert
    assert loaded[0].recognizer is RecognizerKind.WHISPER
