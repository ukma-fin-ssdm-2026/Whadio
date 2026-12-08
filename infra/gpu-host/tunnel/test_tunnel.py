import os
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("tunnel.sh")


def _tunnel(tmp_path: Path, **env: str) -> tuple[int, list[str]]:
    (tmp_path / "bin").mkdir()
    stub = tmp_path / "bin" / "ssh"
    stub.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "$LOG"\n')
    stub.chmod(0o755)
    log = tmp_path / "log"
    result = subprocess.run(
        [SCRIPT],
        env={
            "PATH": f"{tmp_path / 'bin'}{os.pathsep}{os.environ['PATH']}",
            "LOG": str(log),
            **env,
        },
        capture_output=True,
        check=False,
    )
    return result.returncode, log.read_text().splitlines() if log.exists() else []


def test_opens_one_forward_from_every_interface_to_the_same_port_on_the_vm(
    tmp_path: Path,
) -> None:
    # Act
    _, arguments = _tunnel(tmp_path, VM_HOST="192.0.2.10", FORWARD_PORT="443")

    # Assert
    forwards = [arguments[i + 1] for i, argument in enumerate(arguments) if argument == "-L"]
    assert forwards == ["0.0.0.0:443:127.0.0.1:443"]


def test_trusts_only_the_pinned_host_key_and_never_asks(tmp_path: Path) -> None:
    # Act
    _, arguments = _tunnel(tmp_path, VM_HOST="192.0.2.10", FORWARD_PORT="5672")

    # Assert
    assert {
        "StrictHostKeyChecking=yes",
        "UserKnownHostsFile=/ssh/known_hosts",
        "GlobalKnownHostsFile=/dev/null",
        "HostKeyAlias=whadio-vm",
        "BatchMode=yes",
        "ExitOnForwardFailure=yes",
    } <= set(arguments)


@pytest.mark.parametrize("port", ["", "22", "5432", "443 -R 2222:localhost:22"])
def test_refuses_a_port_the_vm_does_not_forward(tmp_path: Path, port: str) -> None:
    # Act
    outcome = _tunnel(tmp_path, VM_HOST="192.0.2.10", FORWARD_PORT=port)

    # Assert
    assert outcome == (64, [])


def test_needs_the_vm_host(tmp_path: Path) -> None:
    # Act
    outcome = _tunnel(tmp_path, FORWARD_PORT="5672")

    # Assert
    assert outcome[0] != 0
