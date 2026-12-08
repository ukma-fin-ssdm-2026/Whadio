import os
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("vm-tunnel.sh")
TUNNEL_USER = "whadio-tunnel:x:999:999::/nonexistent:/usr/sbin/nologin"
KEYGEN = shutil.which("ssh-keygen")

# Each stub logs its call; the tunnel user exists while $STATE/user does.
STUBS = {
    "id": 'echo "${UID_STUB:-0}"',
    "getent": """
if [ "$#" = 2 ]; then [ -f "$STATE/user" ] && echo "$TUNNEL_USER"; exit $?; fi
printf 'root:x:0:0::/root:/bin/bash\\nalice:x:1000:1000::/home/alice:/bin/bash\\n'
printf 'daemon:x:1:1::/usr/sbin:/usr/sbin/nologin\\n'
[ -f "$STATE/user" ] && echo "$TUNNEL_USER"
exit 0
""",
    "useradd": 'echo "useradd $*" >> "$LOG"; touch "$STATE/user"',
    "usermod": 'echo "usermod $*" >> "$LOG"',
    "userdel": 'echo "userdel $*" >> "$LOG"; rm "$STATE/user"',
    "pkill": 'echo "pkill $*" >> "$LOG"; exit 1',
    "pgrep": "echo 0; exit 1",
    "systemctl": 'echo "systemctl $*" >> "$LOG"',
    "sshd": """
case "$1" in
  -t) echo "sshd -t" >> "$LOG"; exit "${SSHD_T_STATUS:-0}" ;;
  -T)
    echo "permitopen any"
    if [ -n "${LEAK:-}" ] && [ -f "$VM_TUNNEL_SSH_DIR/sshd_config.d/60-whadio-tunnel.conf" ]; then
      echo "x11forwarding no"
    fi ;;
esac
""",
}


@dataclass(frozen=True)
class Vm:
    root: Path

    @property
    def config(self) -> Path:
        return self.root / "ssh" / "sshd_config.d" / "60-whadio-tunnel.conf"

    @property
    def keys(self) -> Path:
        return self.root / "ssh" / "whadio-tunnel" / "authorized_keys"

    def run(self, *arguments: str, **statuses: str) -> subprocess.CompletedProcess[str]:
        env = {
            **os.environ,
            **statuses,
            "PATH": f"{self.root / 'bin'}{os.pathsep}{os.environ['PATH']}",
            "VM_TUNNEL_SSH_DIR": str(self.root / "ssh"),
            "LOG": str(self.root / "log"),
            "STATE": str(self.root),
            "TUNNEL_USER": TUNNEL_USER,
        }
        return subprocess.run(
            [SCRIPT, *arguments], env=env, capture_output=True, text=True, check=False
        )

    def calls(self) -> list[str]:
        return (self.root / "log").read_text().splitlines()

    def user_exists(self) -> bool:
        return (self.root / "user").exists()

    def key(self, name: str) -> str:
        return (self.root / name).read_text().split()[1]


def _key_pair(path: Path) -> None:
    assert KEYGEN is not None
    subprocess.run([KEYGEN, "-q", "-t", "ed25519", "-N", "", "-C", "a@b", "-f", path], check=True)


@pytest.fixture
def vm(tmp_path: Path) -> Vm:
    (tmp_path / "bin").mkdir()
    for name, body in STUBS.items():
        stub = tmp_path / "bin" / name
        stub.write_text(f"#!/bin/sh\n{body}")
        stub.chmod(0o755)
    (tmp_path / "ssh").mkdir()
    _key_pair(tmp_path / "ssh" / "ssh_host_ed25519_key")
    _key_pair(tmp_path / "gpu-host")
    (tmp_path / "log").touch()
    return Vm(tmp_path)


def test_runs_only_as_root(vm: Vm) -> None:
    # Act
    result = vm.run("status", UID_STUB="1000")

    # Assert
    assert result.returncode == 77


@pytest.mark.parametrize("arguments", [(), ("add",), ("remove", "extra"), ("start",)])
def test_wrong_arguments_print_the_usage(vm: Vm, arguments: tuple[str, ...]) -> None:
    # Act
    result = vm.run(*arguments)

    # Assert
    assert result.returncode == 64


@pytest.mark.parametrize(
    "content",
    [
        'command="/bin/sh" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA',
        "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ",
        "ssh-ed25519 AAAA",
        "",
    ],
)
def test_add_refuses_anything_but_one_ed25519_public_key(vm: Vm, content: str) -> None:
    # Arrange
    (vm.root / "key.pub").write_text(content)

    # Act
    result = vm.run("add", str(vm.root / "key.pub"))

    # Assert
    assert (result.returncode, vm.config.exists()) == (65, False)


def test_add_restricts_the_key_to_the_two_forwards_without_its_comment(vm: Vm) -> None:
    # Act
    vm.run("add", str(vm.root / "gpu-host.pub"))

    # Assert
    assert vm.keys.read_text() == (
        'restrict,port-forwarding,permitopen="127.0.0.1:5672",permitopen="127.0.0.1:443",'
        f'command="/usr/sbin/nologin" ssh-ed25519 {vm.key("gpu-host.pub")} whadio-gpu-host\n'
    )


def test_add_allows_the_tunnel_user_only_local_forwards_to_the_two_targets(vm: Vm) -> None:
    # Act
    vm.run("add", str(vm.root / "gpu-host.pub"))

    # Assert
    lines = {line.strip() for line in vm.config.read_text().splitlines()}
    assert {
        "Match User whadio-tunnel",
        "AllowTcpForwarding local",
        "PermitOpen 127.0.0.1:5672 127.0.0.1:443",
        "PermitListen none",
        "PermitTTY no",
    } <= lines


def test_add_creates_a_system_user_without_a_shell_or_groups(vm: Vm) -> None:
    # Act
    vm.run("add", str(vm.root / "gpu-host.pub"))

    # Assert
    assert (
        "useradd --system --user-group --shell /usr/sbin/nologin --home-dir /nonexistent "
        "--no-create-home whadio-tunnel"
    ) in vm.calls()


def test_add_again_keeps_one_user_and_one_key(vm: Vm) -> None:
    # Act
    vm.run("add", str(vm.root / "gpu-host.pub"))
    vm.run("add", str(vm.root / "gpu-host.pub"))

    # Assert
    useradds = [call for call in vm.calls() if call.startswith("useradd")]
    assert (len(useradds), len(vm.keys.read_text().splitlines())) == (1, 1)


def test_add_reloads_sshd_only_after_it_accepts_the_files(vm: Vm) -> None:
    # Act
    vm.run("add", str(vm.root / "gpu-host.pub"))

    # Assert
    calls = vm.calls()
    assert calls.index("sshd -t") < calls.index("systemctl try-reload-or-restart ssh.service")


def test_add_prints_the_host_key_for_the_gpu_host_to_pin(vm: Vm) -> None:
    # Act
    result = vm.run("add", str(vm.root / "gpu-host.pub"))

    # Assert
    host_key = vm.key("ssh/ssh_host_ed25519_key.pub")
    assert f"whadio-vm ssh-ed25519 {host_key}" in result.stdout.splitlines()


def test_configuration_sshd_refuses_is_replaced_by_the_previous_one(vm: Vm) -> None:
    # Arrange
    vm.config.parent.mkdir()
    vm.config.write_text("# previous\n")

    # Act
    result = vm.run("add", str(vm.root / "gpu-host.pub"), SSHD_T_STATUS="255")

    # Assert
    assert (result.returncode, vm.config.read_text(), vm.keys.exists()) == (
        78,
        "# previous\n",
        False,
    )


def test_change_to_another_users_settings_is_undone_without_a_reload(vm: Vm) -> None:
    # Act
    result = vm.run("add", str(vm.root / "gpu-host.pub"), LEAK="1")

    # Assert
    reloaded = any(call.startswith("systemctl") for call in vm.calls())
    assert (result.returncode, vm.config.exists(), reloaded) == (78, False, False)


def test_remove_deletes_the_user_and_its_sshd_files(vm: Vm) -> None:
    # Arrange
    vm.run("add", str(vm.root / "gpu-host.pub"))

    # Act
    vm.run("remove")

    # Assert
    assert (vm.user_exists(), vm.config.exists(), vm.keys.parent.exists()) == (False, False, False)


def test_remove_ends_the_open_tunnels(vm: Vm) -> None:
    # Arrange
    vm.run("add", str(vm.root / "gpu-host.pub"))

    # Act
    result = vm.run("remove")

    # Assert
    assert (result.returncode, "pkill -KILL -u whadio-tunnel" in vm.calls()) == (0, True)


def test_status_without_the_user_says_to_add_it(vm: Vm) -> None:
    # Act
    result = vm.run("status")

    # Assert
    assert "whadio-tunnel does not exist: run vm-tunnel.sh add" in result.stdout
