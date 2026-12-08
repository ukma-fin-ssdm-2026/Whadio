import importlib.util
import json
import zipfile
from pathlib import Path
from types import ModuleType

import pytest


def _load() -> ModuleType:
    path = Path(__file__).with_name("package_extension.py")
    spec = importlib.util.spec_from_file_location("package_extension", path)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


packager = _load()


def _extension(root: Path, version: str | int = "0.26.0") -> Path:
    source = root / "extension"
    source.mkdir(parents=True)
    (source / "manifest.json").write_text(json.dumps({"version": version}), encoding="utf-8")
    (source / "background.js").write_text("", encoding="utf-8")
    (source / "background.test.js").write_text("", encoding="utf-8")
    (source / "biome.jsonc").write_text("", encoding="utf-8")
    return source


def test_archive_holds_the_extension_without_development_files(tmp_path: Path) -> None:
    # Arrange
    source = _extension(tmp_path)

    # Act
    archive = packager.package(source, tmp_path, tmp_path)

    # Assert
    with zipfile.ZipFile(archive) as bundle:
        assert sorted(bundle.namelist()) == ["background.js", "manifest.json"]


def test_archive_is_named_after_the_manifest_version(tmp_path: Path) -> None:
    # Arrange
    source = _extension(tmp_path)

    # Act
    archive = packager.package(source, tmp_path, tmp_path)

    # Assert
    assert archive == tmp_path.resolve() / "whadio-extension-0.26.0.zip"


def test_source_outside_the_root_is_refused(tmp_path: Path) -> None:
    # Arrange
    root = tmp_path / "repository"
    root.mkdir()
    source = _extension(tmp_path / "elsewhere")

    # Act / Assert
    with pytest.raises(SystemExit, match="outside"):
        packager.package(source, root, root)


def test_destination_outside_the_root_is_refused(tmp_path: Path) -> None:
    # Arrange
    root = tmp_path / "repository"
    source = _extension(root)

    # Act / Assert
    with pytest.raises(SystemExit, match="outside"):
        packager.package(source, root / ".." / "..", root)


@pytest.mark.parametrize(
    "version",
    [
        "../../escaped",
        "1.0/../..",
        "1.0.0.0.0",
        "v1.0",
        "1.0-beta",
        "",
        "\u0661.\u0660",
        1,
        "99999",
        "1.65536",
        "01",
        "1.02",
        "0",
        "0.0.0",
    ],
)
def test_version_chrome_would_not_accept_is_refused(tmp_path: Path, version: str | int) -> None:
    # Arrange
    source = _extension(tmp_path, version)

    # Act / Assert
    with pytest.raises(SystemExit, match="invalid version"):
        packager.package(source, tmp_path, tmp_path)


@pytest.mark.parametrize("version", ["1", "0.1", "1.0.0.0", "65535.0.0.65535"])
def test_version_chrome_accepts_names_the_archive(tmp_path: Path, version: str) -> None:
    # Arrange
    source = _extension(tmp_path, version)

    # Act
    archive = packager.package(source, tmp_path, tmp_path)

    # Assert
    assert archive.name == f"whadio-extension-{version}.zip"


def test_manifest_without_version_is_refused(tmp_path: Path) -> None:
    # Arrange
    source = _extension(tmp_path)
    (source / "manifest.json").write_text("{}", encoding="utf-8")

    # Act / Assert
    with pytest.raises(SystemExit, match="no version"):
        packager.package(source, tmp_path, tmp_path)
