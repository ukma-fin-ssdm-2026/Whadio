#!/bin/sh
# Holds one local forward from this container to the same port on the main host's loopback, over
# SSH as whadio-tunnel. Docker's restart policy reconnects it after ssh exits.
set -eu

: "${VM_HOST:?set VM_HOST to the main host}"
case ${FORWARD_PORT:-} in
    5672 | 443) ;;
    *)
        echo "FORWARD_PORT must be 5672 or 443" >&2
        exit 64
        ;;
esac

# HostKeyAlias matches the name vm-tunnel.sh prints in the known_hosts line.
exec ssh -N -F /dev/null \
    -L "0.0.0.0:$FORWARD_PORT:127.0.0.1:$FORWARD_PORT" \
    -l whadio-tunnel -p "${VM_PORT:-22}" -i /ssh/id_ed25519 \
    -o HostKeyAlias=whadio-vm \
    -o UserKnownHostsFile=/ssh/known_hosts -o GlobalKnownHostsFile=/dev/null \
    -o StrictHostKeyChecking=yes -o UpdateHostKeys=no \
    -o IdentitiesOnly=yes -o BatchMode=yes \
    -o ExitOnForwardFailure=yes -o ConnectTimeout=15 \
    -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -o ForwardAgent=no -o ForwardX11=no -o PermitLocalCommand=no \
    "$VM_HOST"
