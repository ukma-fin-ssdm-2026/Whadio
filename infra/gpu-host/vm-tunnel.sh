#!/usr/bin/env bash
# Lets the GPU host's key open SSH forwards to the broker and nginx on this host's loopback, and
# nothing else, as the local user whadio-tunnel. Run with sudo: `add <public key file>` (again to
# replace the key), `remove` or `status`. A change is undone when sshd refuses it or when the
# effective sshd settings of any other login user differ afterwards.
# Exit codes: 64 usage, 65 not an ed25519 public key, 77 not root, 78 change undone.
set -euo pipefail

readonly TUNNEL_USER=whadio-tunnel
readonly TARGETS=(127.0.0.1:5672 127.0.0.1:443)
readonly SSH_DIR=${VM_TUNNEL_SSH_DIR:-/etc/ssh}
readonly CONFIG=$SSH_DIR/sshd_config.d/60-whadio-tunnel.conf
readonly KEYS=$SSH_DIR/whadio-tunnel/authorized_keys

main() {
    if [[ $(id -u) != 0 ]]; then
        echo "Run vm-tunnel.sh with sudo" >&2
        return 77
    fi
    case "${1:-}:$#" in
        add:2) add "$2" ;;
        remove:1) remove ;;
        status:1) status ;;
        *)
            echo "usage: vm-tunnel.sh add <public key file> | remove | status" >&2
            return 64
            ;;
    esac
}

add() {
    local key
    if ! key=$(public_key "$1"); then
        echo "$1 does not hold an ssh-ed25519 public key" >&2
        return 65
    fi
    local permits
    permits=$(printf ',permitopen="%s"' "${TARGETS[@]}")
    change "$(match_block)" \
        "restrict,port-forwarding$permits,command=\"/usr/sbin/nologin\" $key whadio-gpu-host"
    if ! getent passwd "$TUNNEL_USER" > /dev/null; then
        # A local system user: one from the instance's metadata keys would get passwordless sudo.
        useradd --system --user-group --shell /usr/sbin/nologin --home-dir /nonexistent \
            --no-create-home "$TUNNEL_USER"
    fi
    usermod --lock "$TUNNEL_USER"
    reload_sshd
    echo "The GPU host's key may now forward to ${TARGETS[*]}"
    known_host
}

remove() {
    change "" ""
    reload_sshd
    if getent passwd "$TUNNEL_USER" > /dev/null; then
        # Ends the open tunnels, which outlive the key; pkill exits 1 when none is open.
        pkill -KILL -u "$TUNNEL_USER" || [[ $? == 1 ]]
        userdel --force "$TUNNEL_USER"
    fi
    rm -rf "$(dirname "$KEYS")"
    echo "Removed $TUNNEL_USER and its sshd settings"
}

status() {
    if ! getent passwd "$TUNNEL_USER" > /dev/null; then
        echo "$TUNNEL_USER does not exist: run vm-tunnel.sh add"
    else
        echo "Key: $(ssh-keygen -l -f "$KEYS" 2> /dev/null || echo none)"
        echo "Open connections: $(pgrep -c -u "$TUNNEL_USER" || true)"
    fi
    known_host
}

# Prints the key without the file's comment, so that only a validated key reaches the key line.
public_key() {
    local type blob
    [[ -f $1 ]] || return 1
    read -r type blob _ < "$1" || [[ -n ${blob:-} ]] || return 1
    [[ $type == ssh-ed25519 && $blob =~ ^[A-Za-z0-9+/]+=*$ ]] || return 1
    ssh-keygen -l -f - <<< "$type $blob" > /dev/null 2>&1 || return 1
    echo "$type $blob"
}

match_block() {
    cat << EOF
# Written by infra/gpu-host/vm-tunnel.sh; change it with that script.
Match User $TUNNEL_USER
    AuthorizedKeysFile $KEYS
    AuthenticationMethods publickey
    AllowTcpForwarding local
    PermitOpen ${TARGETS[*]}
    PermitListen none
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTTY no
    ForceCommand /usr/sbin/nologin
    ClientAliveInterval 15
    ClientAliveCountMax 3
EOF
}

# Writes the sshd drop-in and the key file, or deletes each one given as empty, and puts both back
# as they were unless sshd accepts the result and every other login user's settings stay the same.
change() {
    local before file
    before=$(other_users_settings) || return 78
    for file in "$CONFIG" "$KEYS"; do
        rm -f "$file.previous"
        if [[ -e $file ]]; then cp -p "$file" "$file.previous"; fi
    done
    write "$CONFIG" "$1"
    write "$KEYS" "$2"
    if ! sshd -t; then
        echo "sshd refused the change; the previous files are back" >&2
        restore
        return 78
    fi
    if [[ $(other_users_settings) != "$before" ]]; then
        echo "The change altered other users' sshd settings; the previous files are back" >&2
        restore
        return 78
    fi
    rm -f "$CONFIG.previous" "$KEYS.previous"
}

write() {
    if [[ -z $2 ]]; then
        rm -f "$1"
        return
    fi
    install -d -m 755 "$(dirname "$1")"
    (umask 022 && echo "$2" > "$1")
}

restore() {
    local file
    for file in "$CONFIG" "$KEYS"; do
        if [[ -e $file.previous ]]; then mv "$file.previous" "$file"; else rm -f "$file"; fi
    done
}

# The effective settings sshd applies to each user with a login shell, but the tunnel user.
other_users_settings() {
    local user shell
    while IFS=: read -r user _ _ _ _ _ shell; do
        if [[ $user == "$TUNNEL_USER" || $shell == */nologin || $shell == */false ]]; then
            continue
        fi
        echo "== $user"
        sshd -T -C "user=$user,host=localhost,addr=127.0.0.1" || return
    done < <(getent passwd)
}

# Ubuntu 24.04 starts sshd from ssh.socket: a running sshd reloads, and one that is not running
# reads the new files when the next connection starts it.
reload_sshd() {
    systemctl try-reload-or-restart ssh.service
}

known_host() {
    local type blob
    read -r type blob _ < "$SSH_DIR/ssh_host_ed25519_key.pub"
    echo "The GPU host pins this line in its known_hosts file:"
    echo "whadio-vm $type $blob"
}

main "$@"; exit
