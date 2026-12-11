#!/usr/bin/env bash
# Makes this machine the GPU host of a public instance, as docs/operations/gpu-host.md describes.
# Run with sudo:
#   init --vm-host <IP> --known-hosts <file> [--instance-host <name>] [--web-broker-user <name>]
#   install [--ref <git ref>] [--dedicated-wsl-distro] | update [--ref <git ref>]
#   status | uninstall [--purge]
# Docker's restart policy supervises every service, so only dockerd must start at boot.
# Exit codes: 64 usage, 65 invalid input, 69 Docker or Compose missing, 77 not root,
# 78 setup missing or in conflict.
set -euo pipefail

readonly ROOT=${GPU_HOST_ROOT:-/opt/whadio-gpu-host}
readonly WSL_CONF=${GPU_HOST_WSL_CONF:-/etc/wsl.conf}
# WSL keeps nvidia-smi here, on a login shell's PATH but not on the PATH sudo gives this script.
readonly WSL_LIB=${GPU_HOST_WSL_LIB:-/usr/lib/wsl/lib}
readonly REPOSITORY=${GPU_HOST_REPOSITORY:-https://github.com/ukma-fin-ssdm-2026/Whadio.git}
readonly ENV_FILE=$ROOT/.env
readonly SERVICE_USER=whadio-gpu
# The user of infra/gpu-host/tunnel/Dockerfile, which must read the key.
readonly TUNNEL_UID=10002

main() {
    if [[ $(id -u) != 0 ]]; then
        echo "Run setup.sh with sudo" >&2
        return 77
    fi
    local command=${1:-}
    shift || true
    case $command in
        init) init "$@" ;;
        install | update) deploy "$command" "$@" ;;
        status)
            if (($#)); then usage; fi
            status
            ;;
        uninstall) uninstall "$@" ;;
        *) usage ;;
    esac
}

usage() {
    echo "usage: setup.sh init --vm-host <IP> --known-hosts <file> [--instance-host <name>]" \
        "[--web-broker-user <name>] | install [--ref <ref>] [--dedicated-wsl-distro] |" \
        "update [--ref <ref>] | status | uninstall [--purge]" >&2
    return 64
}

init() {
    local vm_host="" known_hosts="" instance_host=app.whadio.com broker_user=whadio-prod
    while (($# >= 2)); do
        case $1 in
            --vm-host) vm_host=$2 ;;
            --known-hosts) known_hosts=$2 ;;
            --instance-host) instance_host=$2 ;;
            --web-broker-user) broker_user=$2 ;;
            *) usage ;;
        esac
        shift 2
    done
    [[ $# == 0 && -n $vm_host && -n $known_hosts ]] || usage
    if [[ ! $vm_host =~ ^[A-Za-z0-9.:-]+$ || $vm_host == "$instance_host" ]]; then
        echo "--vm-host must be the main host's address: $instance_host leads to the HTTPS tunnel" \
            "on the GPU host's network" >&2
        return 65
    fi
    if ! grep -q '^whadio-vm ssh-ed25519 ' "$known_hosts" 2> /dev/null ||
        ! ssh-keygen -l -f "$known_hosts" > /dev/null 2>&1; then
        echo "$known_hosts must hold the whadio-vm line that vm-tunnel.sh prints" >&2
        return 65
    fi
    local asr notes token
    asr=$(secret "Broker password of whadio-asr")
    notes=$(secret "Broker password of whadio-notes")
    token=$(secret "Hugging Face token for the model download")

    if ! getent passwd "$SERVICE_USER" > /dev/null; then
        useradd --system --user-group --shell /usr/sbin/nologin --home-dir "$ROOT" \
            --no-create-home "$SERVICE_USER"
    fi
    install -d -m 700 "$ROOT" "$ROOT/ssh"
    chown "$SERVICE_USER:" "$ROOT"
    if [[ ! -f $ROOT/ssh/id_ed25519 ]]; then
        ssh-keygen -q -t ed25519 -N "" -C whadio-gpu-host -f "$ROOT/ssh/id_ed25519"
    fi
    grep '^whadio-vm ' "$known_hosts" > "$ROOT/ssh/known_hosts"
    chmod 644 "$ROOT/ssh/known_hosts"
    chown -R "$TUNNEL_UID:$TUNNEL_UID" "$ROOT/ssh"
    (umask 077 && cat > "$ENV_FILE.new") << EOF
# Written by infra/gpu-host/setup.sh init; install and update set COMPOSE_FILE.
COMPOSE_PROJECT_NAME=whadio-gpu-host
COMPOSE_PROFILES=gpu-host
GPU_HOST_VM_HOST=$vm_host
GPU_HOST_INSTANCE_HOST=$instance_host
GPU_HOST_SSH_DIR=$ROOT/ssh
RABBITMQ_USER=$broker_user
RABBITMQ_ASR_PASSWORD=$asr
RABBITMQ_NOTES_PASSWORD=$notes
WHADIO_ASR__DIARIZATION__HF_TOKEN=$token
WHADIO_NOTES__LLM__MODEL=gemma4:12b-it-qat
# compose.yaml requires these, but no service of the GPU host reads them.
POSTGRES_PASSWORD=unused
WHADIO_DB_OWNER_PASSWORD=unused
WHADIO_DB_APP_PASSWORD=unused
RABBITMQ_PASSWORD=unused
WHADIO_STORAGE__ACCESS_KEY=unused
WHADIO_STORAGE__SECRET_KEY=unused
EOF
    mv "$ENV_FILE.new" "$ENV_FILE"
    echo "Wrote $ENV_FILE. On the main host, in its Whadio checkout, run:"
    echo "printf '%s\n' '$(< "$ROOT/ssh/id_ed25519.pub")' > /tmp/whadio-gpu-host.pub &&" \
        "sudo infra/gpu-host/vm-tunnel.sh add /tmp/whadio-gpu-host.pub"
    echo "Then run: sudo infra/gpu-host/setup.sh install"
}

# Reads a value without echoing it. The value ends up in an AMQP URL, so only URL-safe characters.
secret() {
    local value
    read -rsp "$1: " value || true
    if [[ -t 0 ]]; then echo >&2; fi
    if [[ ! $value =~ ^[A-Za-z0-9._~-]+$ ]]; then
        echo "$1 must be letters, digits and . _ ~ - only" >&2
        return 65
    fi
    echo "$value"
}

deploy() {
    local kind=$1 ref=origin/main dedicated=false
    shift
    while (($#)); do
        case $kind:$1 in
            *:--ref)
                if (($# < 2)); then usage; fi
                ref=$2
                shift
                ;;
            install:--dedicated-wsl-distro) dedicated=true ;;
            *) usage ;;
        esac
        shift
    done
    if [[ ! $ref =~ ^[A-Za-z0-9][A-Za-z0-9._/#-]*$ ]]; then
        echo "--ref must name a branch, tag or commit" >&2
        return 65
    fi
    if [[ ! -f $ENV_FILE ]]; then
        echo "Run setup.sh init first" >&2
        return 78
    fi
    check_docker
    if [[ $kind == install ]]; then start_docker_at_boot "$dedicated"; fi
    checkout "$ref"
    set_env COMPOSE_FILE "$(compose_files)"
    compose build
    if grep -q '^WHADIO_ASR__DIARIZATION__HF_TOKEN=.' "$ENV_FILE"; then
        compose run --rm asr-models
        # The models are in their volume now, and nothing here needs the token any more.
        sed -i '/^WHADIO_ASR__DIARIZATION__HF_TOKEN=/d' "$ENV_FILE"
    fi
    compose run --rm llm-models
    compose up --detach --wait --wait-timeout 600 --remove-orphans
    status
}

check_docker() {
    local version
    if ! docker version --format '{{.Server.Version}}' > /dev/null 2>&1; then
        echo "Docker Engine is not installed or not running" >&2
        return 69
    fi
    version=$(docker compose version --short 2> /dev/null || true)
    # compose.gpu-host.cpu.yaml uses !reset, which Compose reads from 2.24.
    if [[ -z $version ]] || ! printf '2.24.0\n%s\n' "${version#v}" | sort -V -C; then
        echo "Docker Compose v2.24 or newer is required, found ${version:-none}" >&2
        return 69
    fi
}

start_docker_at_boot() {
    local wsl=false wsl_conf_changed=false
    if [[ $(uname -r) == *[Mm]icrosoft* ]]; then wsl=true; fi
    if [[ $1 == true && $wsl == false ]]; then
        echo "--dedicated-wsl-distro applies only inside WSL" >&2
        return 64
    fi
    if [[ $(ps -p 1 -o comm=) == systemd ]]; then
        systemctl enable --now docker.service
    elif [[ $wsl == true ]]; then
        wsl_section boot "command=service docker start"
        wsl_conf_changed=true
    else
        echo "Make this system's init start Docker at boot: Docker then starts the GPU host again"
    fi
    if [[ $1 == true ]]; then
        wsl_section automount "enabled=false"
        wsl_section interop "enabled=false" "appendWindowsPath=false"
        wsl_conf_changed=true
    fi
    if [[ $wsl_conf_changed == true ]]; then
        echo "Run 'wsl --shutdown' in Windows and start the distro again, so that $WSL_CONF applies"
    fi
}

# Appends a section to wsl.conf, or checks the lines of an existing one, which it never changes.
wsl_section() {
    local name=$1 body line
    shift
    if ! grep -qxF "[$name]" "$WSL_CONF" 2> /dev/null; then
        printf '\n[%s]\n' "$name" >> "$WSL_CONF"
        printf '%s\n' "$@" >> "$WSL_CONF"
        return
    fi
    body=$(awk -v section="[$name]" '$0 == section {inside = 1; next} /^\[/ {inside = 0} inside' \
        "$WSL_CONF")
    for line; do
        if ! grep -qxF -- "$line" <<< "$body"; then
            echo "$WSL_CONF has a [$name] section without '$line': add it there" >&2
            return 78
        fi
    done
}

checkout() {
    if [[ ! -d $ROOT/src/.git ]]; then
        as_service git clone --quiet "$REPOSITORY" "$ROOT/src"
    fi
    as_service git -C "$ROOT/src" fetch --quiet origin
    as_service git -C "$ROOT/src" checkout --quiet --detach "$1"
    ln -sfn ../.env "$ROOT/src/.env"
}

as_service() {
    runuser -u "$SERVICE_USER" -- "$@"
}

compose_files() {
    local runtimes devices
    if nvidia-smi > /dev/null 2>&1 || "$WSL_LIB/nvidia-smi" > /dev/null 2>&1; then
        runtimes=$(docker info --format '{{json .Runtimes}}' 2> /dev/null || true)
        devices=$(nvidia-ctk cdi list 2> /dev/null || true)
        if [[ $runtimes == *'"nvidia"'* || $devices == *nvidia.com/gpu=* ]]; then
            echo "NVIDIA GPU found: the ASR worker and Ollama use it" >&2
            echo compose.yaml:compose.cuda.yaml:compose.gpu-host.yaml
            return
        fi
        echo "Docker has no NVIDIA runtime or CDI device: install the NVIDIA Container Toolkit" \
            "to use the GPU; running on the CPU" >&2
    else
        echo "No NVIDIA GPU found: the ASR worker and Ollama use the CPU" >&2
    fi
    echo compose.yaml:compose.gpu-host.yaml:compose.gpu-host.cpu.yaml
}

set_env() {
    sed -i "/^$1=/d" "$ENV_FILE"
    echo "$1=$2" >> "$ENV_FILE"
}

compose() {
    (cd "$ROOT/src" && docker compose "$@")
}

status() {
    if [[ ! -f $ROOT/src/.env ]]; then
        echo "Not installed: run setup.sh init and install" >&2
        return 78
    fi
    compose ps --all --format 'table {{.Service}}\t{{.Status}}'
    local worker connection
    for worker in asr-worker notes-worker; do
        connection=down
        # 1628 is port 5672 in /proc/net/tcp, and 01 an established connection.
        if compose exec -T "$worker" grep -Eq ' [0-9A-F]{8}:1628 01 ' /proc/net/tcp \
            2> /dev/null; then
            connection=up
        fi
        echo "$worker: broker connection $connection; last supervision message:" \
            "$(compose logs --no-log-prefix --tail 200 "$worker" 2> /dev/null |
                grep 'whadio\.workers\.supervision' | tail -n 1 || true)"
    done
}

uninstall() {
    local purge=false
    case "${1:-}:$#" in
        :0) ;;
        --purge:1) purge=true ;;
        *) usage ;;
    esac
    if [[ -f $ROOT/src/.env && $purge == true ]]; then
        compose down --remove-orphans --volumes
    elif [[ -f $ROOT/src/.env ]]; then
        compose down --remove-orphans
    fi
    if [[ $purge == true ]]; then
        rm -rf "$ROOT"
        if getent passwd "$SERVICE_USER" > /dev/null; then userdel "$SERVICE_USER"; fi
        echo "Removed $ROOT with the key, the settings and the models"
    else
        echo "Stopped; $ROOT keeps the key, the settings and the models for uninstall --purge"
    fi
    echo "On the main host, revoke the key with: sudo infra/gpu-host/vm-tunnel.sh remove"
}

main "$@"; exit
