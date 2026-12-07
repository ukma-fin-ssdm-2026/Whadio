import json
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEV_ONLY_FILES = {"biome.jsonc", "vitest.config.mjs"}
TEST_SUFFIX = ".test.js"
# Chrome's manifest format: one to four dot-separated integers. It also keeps the archive name a
# plain file name, since the version is interpolated into it.
VERSION = re.compile(r"[0-9]{1,5}(?:\.[0-9]{1,5}){0,3}")


def _inside(path: Path, root: Path) -> Path:
    resolved = path.resolve()
    if not resolved.is_relative_to(root.resolve()):
        sys.exit(f"{path} is outside {root}")
    return resolved


def package(source: Path, destination: Path, root: Path = ROOT) -> Path:
    source = _inside(source, root)
    destination = _inside(destination, root)
    match json.loads((source / "manifest.json").read_text(encoding="utf-8")):
        case {"version": str(version)} if VERSION.fullmatch(version):
            archive = destination / f"whadio-extension-{version}.zip"
        case {"version": _}:
            sys.exit("manifest.json has an invalid version")
        case _:
            sys.exit("manifest.json has no version")
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
        for path in sorted(source.rglob("*")):
            if (
                path.is_file()
                and path.name not in DEV_ONLY_FILES
                and not path.name.endswith(TEST_SUFFIX)
            ):
                bundle.write(path, path.relative_to(source))
    return archive


def main() -> None:
    sys.stdout.write(f"{package(Path(sys.argv[1]), Path(sys.argv[2]))}\n")


if __name__ == "__main__":
    main()
