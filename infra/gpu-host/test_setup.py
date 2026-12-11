import os
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("setup.sh")
KEYGEN = shutil.which("ssh-keygen")
SECRETS = ("asr-secret-1", "notes-secret-2", "hf_token3")
CUDA = "compose.yaml:compose.cuda.yaml:compose.gpu-host.yaml"
CPU = "compose.yaml:compose.gpu-host.yaml:compose.gpu-host.cpu.yaml"
BOOT = "\n[boot]\ncommand=service docker start\n"
CUT_OFF = "\n[automount]\nenabled=false\n\n[interop]\nenabled=false\nappendWindowsPath=false\n"
WSL = "5.15.167.4-microsoft-standard-WSL2"

# Each stub logs its call; whadio-gpu exists while $STATE/user does.
STUBS = {
    "id": 'echo "${UID_STUB:-0}"',
    "getent": '[ -f "$STATE/user" ]',
    "useradd": 'echo "useradd $*" >> "$LOG"; touch "$STATE/user"',
    "userdel": 'echo "userdel $*" >> "$LOG"; rm "$STATE/user"',
    "chown": 'echo "chown $*" >> "$LOG"',
    "runuser": 'shift 3; exec "$@"',
    "git": 'echo "git $*" >> "$LOG"; [ "$1" = clone ] && mkdir -p "$4/.git"; exit 0',
    "systemctl": 'echo "systemctl $*" >> "$LOG"',
    "nvidia-smi": 'exit "${NVIDIA_SMI_STATUS:-1}"',
    "nvidia-ctk": 'echo "${CDI_DEVICES:-}"',
    "ps": 'echo "${PID1:-systemd}"',
    "uname": 'echo "${KERNEL:-6.12.0-amd64}"',
    "docker": """
echo "docker $*" >> "$LOG"
case "$*" in
  "version --format"*) exit "${DOCKER_STATUS:-0}" ;;
  "compose version --short") echo "${COMPOSE_VERSION:-2.40.0}" ;;
  "info --format"*) echo "${RUNTIMES:-{}}" ;;
  "compose run --rm asr-models") exit "${DOWNLOAD_STATUS:-0}" ;;
  "compose exec"*) exit "${EXEC_STATUS:-0}" ;;
esac
""",
}


@dataclass(frozen=True)
class GpuHost:
    root: Path

    @property
    def home(self) -> Path:
        return self.root / "opt"

    @property
    def wsl_conf(self) -> Path:
        return self.root / "wsl.conf"

    @property
    def wsl_lib(self) -> Path:
        return self.root / "wsl-lib"

    def run(
        self, *arguments: str, stdin: str = "\n".join(SECRETS), **env: str
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [SCRIPT, *arguments],
            input=stdin,
            env={
                **os.environ,
                **env,
                "PATH": f"{self.root / 'bin'}{os.pathsep}{os.environ['PATH']}",
                "GPU_HOST_ROOT": str(self.home),
                "GPU_HOST_WSL_CONF": str(self.wsl_conf),
                "GPU_HOST_WSL_LIB": str(self.wsl_lib),
                "LOG": str(self.root / "log"),
                "STATE": str(self.root),
            },
            capture_output=True,
            text=True,
            check=False,
        )

    def init(
        self, *options: str, stdin: str = "\n".join(SECRETS)
    ) -> subprocess.CompletedProcess[str]:
        known_hosts = str(self.root / "known_hosts")
        arguments = ("init", "--vm-host", "192.0.2.10", "--known-hosts", known_hosts, *options)
        return self.run(*arguments, stdin=stdin)

    def calls(self) -> list[str]:
        return (self.root / "log").read_text().splitlines()

    def settings(self) -> dict[str, str]:
        lines = (self.home / ".env").read_text().splitlines()
        return dict(line.split("=", 1) for line in lines if not line.startswith("#"))


@pytest.fixture
def host(tmp_path: Path) -> GpuHost:
    (tmp_path / "bin").mkdir()
    for name, body in STUBS.items():
        stub = tmp_path / "bin" / name
        stub.write_text(f"#!/bin/sh\n{body}")
        stub.chmod(0o755)
    assert KEYGEN is not None
    subprocess.run([KEYGEN, "-q", "-t", "ed25519", "-N", "", "-f", tmp_path / "vm"], check=True)
    kind, blob, _ = (tmp_path / "vm.pub").read_text().split()
    (tmp_path / "known_hosts").write_text(f"whadio-vm {kind} {blob}\n")
    (tmp_path / "log").touch()
    return GpuHost(tmp_path)


@pytest.fixture
def initialised(host: GpuHost) -> GpuHost:
    host.init()
    return host


def test_runs_only_as_root(host: GpuHost) -> None:
    # Act
    result = host.run("status", UID_STUB="1000")

    # Assert
    assert result.returncode == 77


@pytest.mark.parametrize(
    "arguments",
    [(), ("init", "--vm-host"), ("install", "--purge"), ("update", "--dedicated-wsl-distro")],
)
def test_wrong_arguments_print_the_usage(host: GpuHost, arguments: tuple[str, ...]) -> None:
    # Act
    result = host.run(*arguments)

    # Assert
    assert result.returncode == 64


@pytest.mark.parametrize(
    ("options", "stdin"),
    [
        (("--instance-host", "192.0.2.10"), "\n".join(SECRETS)),
        ((), "pass@word\nnotes\nhf\n"),
        ((), "asr\nnotes\n"),
    ],
)
def test_init_refuses_bad_input_before_writing_anything(
    host: GpuHost, options: tuple[str, ...], stdin: str
) -> None:
    # Act
    result = host.init(*options, stdin=stdin)

    # Assert
    assert (result.returncode, host.home.exists()) == (65, False)


def test_init_refuses_known_hosts_without_the_pinned_vm_line(host: GpuHost) -> None:
    # Arrange
    (host.root / "known_hosts").write_text("app.whadio.com ssh-ed25519 AAAA\n")

    # Act
    result = host.init()

    # Assert
    assert result.returncode == 65


def test_init_writes_the_settings_readable_by_root_only(initialised: GpuHost) -> None:
    # Act
    mode = (initialised.home / ".env").stat().st_mode & 0o777

    # Assert
    assert mode == 0o600


def test_init_writes_the_secrets_the_web_broker_user_and_the_required_placeholders(
    initialised: GpuHost,
) -> None:
    # Act
    settings = initialised.settings()

    # Assert
    assert {
        "COMPOSE_PROFILES": "gpu-host",
        "GPU_HOST_VM_HOST": "192.0.2.10",
        "GPU_HOST_INSTANCE_HOST": "app.whadio.com",
        "RABBITMQ_USER": "whadio-prod",
        "RABBITMQ_ASR_PASSWORD": SECRETS[0],
        "RABBITMQ_NOTES_PASSWORD": SECRETS[1],
        "WHADIO_ASR__DIARIZATION__HF_TOKEN": SECRETS[2],
        "POSTGRES_PASSWORD": "unused",
        "RABBITMQ_PASSWORD": "unused",
        "WHADIO_STORAGE__SECRET_KEY": "unused",
    }.items() <= settings.items()


def test_init_keeps_the_secrets_out_of_the_output_and_the_call_log(host: GpuHost) -> None:
    # Act
    result = host.init()

    # Assert
    seen = result.stdout + result.stderr + "\n".join(host.calls())
    assert [secret for secret in SECRETS if secret in seen] == []


def test_init_prints_the_vm_command_with_the_new_public_key(initialised: GpuHost) -> None:
    # Arrange
    public_key = (initialised.home / "ssh" / "id_ed25519.pub").read_text().strip()

    # Act
    result = initialised.init()

    # Assert
    assert (
        f"printf '%s\\n' '{public_key}' > /tmp/whadio-gpu-host.pub && "
        "sudo infra/gpu-host/vm-tunnel.sh add /tmp/whadio-gpu-host.pub"
    ) in result.stdout.splitlines()


def test_init_gives_the_key_to_the_tunnel_containers_user(initialised: GpuHost) -> None:
    # Assert
    assert f"chown -R 10002:10002 {initialised.home / 'ssh'}" in initialised.calls()


@pytest.mark.parametrize("env", [{"DOCKER_STATUS": "1"}, {"COMPOSE_VERSION": "2.23.3"}])
def test_install_needs_docker_and_compose_2_24(initialised: GpuHost, env: dict[str, str]) -> None:
    # Act
    result = initialised.run("install", **env)

    # Assert
    assert result.returncode == 69


def test_install_before_init_is_refused(host: GpuHost) -> None:
    # Act
    result = host.run("install")

    # Assert
    assert result.returncode == 78


@pytest.mark.parametrize(
    ("env", "files"),
    [
        ({"NVIDIA_SMI_STATUS": "0", "RUNTIMES": '{"nvidia":{},"runc":{}}'}, CUDA),
        ({"NVIDIA_SMI_STATUS": "0", "CDI_DEVICES": "nvidia.com/gpu=all"}, CUDA),
        ({"NVIDIA_SMI_STATUS": "0"}, CPU),
        ({}, CPU),
    ],
)
def test_install_runs_on_the_gpu_only_when_docker_can_use_it(
    initialised: GpuHost, env: dict[str, str], files: str
) -> None:
    # Act
    initialised.run("install", **env)

    # Assert
    assert initialised.settings()["COMPOSE_FILE"] == files


def test_install_finds_nvidia_smi_in_the_wsl_folder_that_sudo_leaves_off_the_path(
    initialised: GpuHost,
) -> None:
    # Arrange
    initialised.wsl_lib.mkdir()
    nvidia_smi = initialised.wsl_lib / "nvidia-smi"
    nvidia_smi.write_text("#!/bin/sh\nexit 0")
    nvidia_smi.chmod(0o755)

    # Act
    initialised.run("install", RUNTIMES='{"nvidia":{},"runc":{}}')

    # Assert
    assert initialised.settings()["COMPOSE_FILE"] == CUDA


def test_install_with_systemd_starts_docker_at_boot(initialised: GpuHost) -> None:
    # Act
    initialised.run("install")

    # Assert
    assert "systemctl enable --now docker.service" in initialised.calls()


def test_install_in_wsl_without_systemd_starts_docker_from_wsl_conf(initialised: GpuHost) -> None:
    # Arrange
    initialised.wsl_conf.write_text("[user]\ndefault=owner\n")

    # Act
    initialised.run("install", PID1="init", KERNEL=WSL)
    initialised.run("install", PID1="init", KERNEL=WSL)

    # Assert
    assert initialised.wsl_conf.read_text() == "[user]\ndefault=owner\n" + BOOT


@pytest.mark.parametrize(
    ("pid1", "wsl_conf"), [("init", BOOT + CUT_OFF), ("systemd", CUT_OFF)], ids=["init", "systemd"]
)
def test_install_in_a_dedicated_wsl_distro_cuts_it_off_windows(
    initialised: GpuHost, pid1: str, wsl_conf: str
) -> None:
    # Act
    initialised.run("install", "--dedicated-wsl-distro", PID1=pid1, KERNEL=WSL)

    # Assert
    assert initialised.wsl_conf.read_text() == wsl_conf


def test_dedicated_wsl_distro_with_systemd_asks_for_a_wsl_restart(initialised: GpuHost) -> None:
    # Act
    result = initialised.run("install", "--dedicated-wsl-distro", KERNEL=WSL)

    # Assert
    assert "Run 'wsl --shutdown'" in result.stdout


def test_dedicated_wsl_distro_flag_outside_wsl_is_refused(initialised: GpuHost) -> None:
    # Act
    result = initialised.run("install", "--dedicated-wsl-distro")

    # Assert
    assert result.returncode == 64


def test_install_keeps_a_different_boot_command_and_stops(initialised: GpuHost) -> None:
    # Arrange
    initialised.wsl_conf.write_text("[boot]\ncommand=mount -a\n")

    # Act
    result = initialised.run("install", PID1="init", KERNEL=WSL)

    # Assert
    assert (result.returncode, initialised.wsl_conf.read_text()) == (
        78,
        "[boot]\ncommand=mount -a\n",
    )


def test_install_with_another_init_says_how_docker_must_start(initialised: GpuHost) -> None:
    # Act
    result = initialised.run("install", PID1="openrc-init")

    # Assert
    assert "Make this system's init start Docker at boot" in result.stdout


def test_install_downloads_the_models_before_it_starts_the_workers(initialised: GpuHost) -> None:
    # Act
    initialised.run("install")

    # Assert
    calls = initialised.calls()
    steps = [
        "docker compose run --rm asr-models",
        "docker compose run --rm llm-models",
        "docker compose up --detach --wait --wait-timeout 600 --remove-orphans",
    ]
    assert [calls.index(step) for step in steps] == sorted(calls.index(step) for step in steps)


def test_install_removes_the_token_after_the_download(initialised: GpuHost) -> None:
    # Act
    initialised.run("install")

    # Assert
    assert "WHADIO_ASR__DIARIZATION__HF_TOKEN" not in initialised.settings()


def test_failed_download_keeps_the_token_and_starts_nothing(initialised: GpuHost) -> None:
    # Act
    result = initialised.run("install", DOWNLOAD_STATUS="1")

    # Assert
    started = any(call.startswith("docker compose up") for call in initialised.calls())
    token = "WHADIO_ASR__DIARIZATION__HF_TOKEN" in initialised.settings()
    assert (result.returncode, token, started) == (1, True, False)


def test_install_checks_out_the_requested_ref(initialised: GpuHost) -> None:
    # Act
    initialised.run("install", "--ref", "v0.27.0")

    # Assert
    assert f"git -C {initialised.home / 'src'} checkout --quiet --detach v0.27.0" in (
        initialised.calls()
    )


def test_ref_that_looks_like_an_option_is_refused(initialised: GpuHost) -> None:
    # Act
    result = initialised.run("update", "--ref", "--orphan")

    # Assert
    assert result.returncode == 65


def test_update_without_the_token_only_pulls_the_ollama_model(initialised: GpuHost) -> None:
    # Arrange
    initialised.run("install")

    # Act
    initialised.run("update")

    # Assert
    downloads = [call for call in initialised.calls() if call.startswith("docker compose run")]
    assert downloads == [
        "docker compose run --rm asr-models",
        "docker compose run --rm llm-models",
        "docker compose run --rm llm-models",
    ]


def test_status_reports_a_worker_without_a_broker_connection(initialised: GpuHost) -> None:
    # Arrange
    initialised.run("install")

    # Act
    result = initialised.run("status", EXEC_STATUS="1")

    # Assert
    assert "asr-worker: broker connection down" in result.stdout


def test_uninstall_stops_the_stack_and_keeps_the_key_and_the_settings(
    initialised: GpuHost,
) -> None:
    # Arrange
    initialised.run("install")

    # Act
    initialised.run("uninstall")

    # Assert
    stopped = "docker compose down --remove-orphans" in initialised.calls()
    assert (stopped, (initialised.home / "ssh" / "id_ed25519").exists()) == (True, True)


def test_uninstall_purge_deletes_the_volumes_the_files_and_the_user(initialised: GpuHost) -> None:
    # Arrange
    initialised.run("install")

    # Act
    initialised.run("uninstall", "--purge")

    # Assert
    calls = initialised.calls()
    assert (
        "docker compose down --remove-orphans --volumes" in calls,
        "userdel whadio-gpu" in calls,
        initialised.home.exists(),
    ) == (True, True, False)
