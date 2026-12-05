import os
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("deploy.sh")
RUNNING = "a" * 40
TARGET = "b" * 40
RUNNING_ENV = f"WHADIO_PUBLIC_URL=https://app.example.test/\nIMAGE_TAG={RUNNING}\n"

# Each stub logs its call and fails when the test sets the matching *_STATUS variable.
STUBS = {
    "git": """
echo "git $*" >> "$LOG"
case "$1" in
  merge-base) exit "${ANCESTOR_STATUS:-0}" ;;
  cat-file) exit "${SCRIPT_STATUS:-0}" ;;
  rev-parse) echo "$RUNNING" ;;
esac
""",
    "gcloud": "printf 'WHADIO_PUBLIC_URL=https://app.example.test/\\nIMAGE_TAG=stale\\n'",
    "curl": """
count=$(( $(cat "$STATE/health" 2>/dev/null || echo 0) + 1 )); echo "$count" > "$STATE/health"
[ "$count" = 1 ] && exit "${HEALTH_STATUS:-0}"
exit "${ROLLBACK_HEALTH_STATUS:-0}"
""",
    "docker": """
case "$*" in
  "compose up"*)
    echo "docker compose up with $(grep '^IMAGE_TAG=' .env)" >> "$LOG"
    if [ ! -f "$STATE/started" ]; then
      touch "$STATE/started"
      [ -n "${MIGRATION:-}" ] && echo r2 > "$STATE/revision"
    fi
    exit 0 ;;
esac
echo "docker $*" >> "$LOG"
case "$*" in
  "compose pull --quiet") exit "${PULL_STATUS:-0}" ;;
  *psql*)
    [ -f "$STATE/started" ] && [ -n "${LATE_REVISION_STATUS:-}" ] && exit "$LATE_REVISION_STATUS"
    cat "$STATE/revision" ;;
  *pg_dump*) echo dump; exit "${DUMP_STATUS:-0}" ;;
  *pg_restore*) cat > /dev/null; touch "$STATE/restored"; exit "${RESTORE_STATUS:-0}" ;;
esac
""",
}


@dataclass(frozen=True)
class Host:
    root: Path

    @property
    def checkout(self) -> Path:
        return self.root / "checkout"

    def deploy(self, sha: str = TARGET, **statuses: str) -> subprocess.CompletedProcess[str]:
        env = {
            **os.environ,
            **statuses,
            "PATH": f"{self.root / 'bin'}{os.pathsep}{os.environ['PATH']}",
            "HOME": str(self.root / "home"),
            "LOG": str(self.root / "log"),
            "STATE": str(self.root / "state"),
            "RUNNING": RUNNING,
        }
        return subprocess.run(
            [self.checkout / "infra" / "deploy" / "deploy.sh", sha],
            cwd=self.checkout,
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )

    def calls(self) -> list[str]:
        return (self.root / "log").read_text().splitlines()

    def restored(self) -> bool:
        return (self.root / "state" / "restored").exists()


@pytest.fixture
def host(tmp_path: Path) -> Host:
    (tmp_path / "bin").mkdir()
    for name, body in STUBS.items():
        stub = tmp_path / "bin" / name
        stub.write_text(f"#!/usr/bin/env bash\n{body}")
        stub.chmod(0o755)
    (tmp_path / "checkout" / "infra" / "deploy").mkdir(parents=True)
    shutil.copy(SCRIPT, tmp_path / "checkout" / "infra" / "deploy" / "deploy.sh")
    (tmp_path / "checkout" / ".env").write_text(RUNNING_ENV)
    (tmp_path / "state").mkdir()
    (tmp_path / "state" / "revision").write_text("r1\n")
    (tmp_path / "home").mkdir()
    (tmp_path / "log").touch()
    return Host(tmp_path)


def test_deploy_pins_the_commit_images_in_env(host: Host) -> None:
    # Act
    host.deploy()

    # Assert
    env = (host.checkout / ".env").read_text().splitlines()
    assert [line for line in env if line.startswith("IMAGE_TAG=")] == [f"IMAGE_TAG={TARGET}"]


def test_sha_that_is_not_full_is_refused(host: Host) -> None:
    # Act
    result = host.deploy("b" * 39)

    # Assert
    assert result.returncode == 64


def test_commit_outside_main_is_refused(host: Host) -> None:
    # Act
    result = host.deploy(ANCESTOR_STATUS="1")

    # Assert
    assert result.returncode == 65


def test_commit_without_the_deploy_script_is_refused_before_any_change(host: Host) -> None:
    # Act
    host.deploy(SCRIPT_STATUS="128")

    # Assert
    assert not any(call.startswith("git checkout") for call in host.calls())


def test_failed_pull_keeps_the_running_configuration(host: Host) -> None:
    # Act
    host.deploy(PULL_STATUS="1")

    # Assert
    assert (host.checkout / ".env").read_text() == RUNNING_ENV


def test_writes_pause_before_the_backup(host: Host) -> None:
    # Act
    host.deploy()

    # Assert
    calls = host.calls()
    stop = calls.index("docker compose stop web scheduler")
    assert stop < next(i for i, call in enumerate(calls) if "pg_dump" in call)


def test_failed_backup_starts_the_running_commit_again(host: Host) -> None:
    # Act
    host.deploy(DUMP_STATUS="1")

    # Assert
    assert host.calls()[-1] == f"docker compose up with IMAGE_TAG={RUNNING}"


def test_failed_backup_keeps_the_earlier_backup_of_the_running_commit(host: Host) -> None:
    # Arrange
    backup = host.root / "home" / "backups" / f"{RUNNING}.dump"
    backup.parent.mkdir()
    backup.write_text("earlier backup")

    # Act
    host.deploy(DUMP_STATUS="1")

    # Assert
    assert backup.read_text() == "earlier backup"


def test_unhealthy_commit_after_a_migration_restores_the_backup(host: Host) -> None:
    # Act
    host.deploy(HEALTH_STATUS="7", MIGRATION="1")

    # Assert
    assert host.restored()


def test_unhealthy_commit_without_a_migration_keeps_the_database(host: Host) -> None:
    # Act
    host.deploy(HEALTH_STATUS="7")

    # Assert
    assert not host.restored()


def test_unhealthy_commit_is_replaced_by_the_running_one(host: Host) -> None:
    # Act
    result = host.deploy(HEALTH_STATUS="7")

    # Assert
    assert (result.returncode, host.calls()[-1]) == (
        1,
        f"docker compose up with IMAGE_TAG={RUNNING}",
    )


def test_failed_restore_needs_a_manual_fix(host: Host) -> None:
    # Act
    result = host.deploy(HEALTH_STATUS="7", MIGRATION="1", RESTORE_STATUS="37")

    # Assert
    assert (result.returncode, "needs a manual fix" in result.stderr) == (2, True)


def test_unknown_revision_during_a_rollback_needs_a_manual_fix_without_a_restore(
    host: Host,
) -> None:
    # Act
    result = host.deploy(HEALTH_STATUS="7", LATE_REVISION_STATUS="1")

    # Assert
    assert (result.returncode, host.restored()) == (2, False)


def test_failed_restart_after_a_rollback_needs_a_manual_fix(host: Host) -> None:
    # Act
    result = host.deploy(HEALTH_STATUS="7", ROLLBACK_HEALTH_STATUS="7")

    # Assert
    assert (result.returncode, "needs a manual fix" in result.stderr) == (2, True)
