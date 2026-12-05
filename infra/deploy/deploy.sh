#!/usr/bin/env bash
# Deploys a commit of main on the public instance from the images CI published for it, and rolls
# back to the running commit if the new one does not come up healthy. CI passes the SHA as the
# forced command of the deploy key; an operator passes it as the argument.
set -euo pipefail

main() {
    local sha=${1:-${SSH_ORIGINAL_COMMAND:-}}
    if [[ ! $sha =~ ^[0-9a-f]{40}$ ]]; then
        echo "usage: deploy.sh <full commit SHA of main>" >&2
        return 64
    fi

    cd "$(dirname "$(readlink -f "$0")")/../.."
    # The checkout's directory, not the script: a checkout replaces the script's file.
    exec 9< .
    if ! flock --nonblock 9; then
        echo "Another deploy is running" >&2
        return 75
    fi

    git fetch --quiet origin main
    if ! git merge-base --is-ancestor "$sha" origin/main; then
        echo "$sha is not on main" >&2
        return 65
    fi
    if ! git cat-file -e "$sha:infra/deploy/deploy.sh" 2> /dev/null; then
        echo "$sha has no infra/deploy/deploy.sh: deploying it would remove the deploy command" >&2
        return 65
    fi

    local previous revision dump
    previous=$(git rev-parse HEAD)
    dump=$HOME/backups/$previous.dump
    mkdir -p "$HOME/backups"
    cp .env .env.previous

    echo "Preparing $sha; $previous keeps running"
    if ! switch_to "$sha" || ! docker compose pull --quiet; then
        echo "Could not prepare $sha; nothing was changed" >&2
        if ! switch_back "$previous"; then
            needs_manual_fix "$previous"
            return 2
        fi
        return 1
    fi

    # Only web and the scheduler write to the database: with them stopped, nothing commits after
    # the backup, so restoring it loses no write the running commit accepted.
    echo "Pausing writes and backing up the database"
    # The dump replaces an earlier one of the same commit only once it is complete.
    if ! docker compose stop web scheduler || ! revision=$(database_revision) ||
        ! docker compose exec -T postgres pg_dump --username=postgres --format=custom whadio \
            > "$dump.partial" || ! mv "$dump.partial" "$dump"; then
        rm -f "$dump.partial"
        echo "Could not back up the database; restarting $previous" >&2
        if ! { switch_back "$previous" && start && healthy; }; then
            needs_manual_fix "$previous"
            return 2
        fi
        return 1
    fi

    echo "Starting $sha"
    if start && healthy; then
        echo "Deployed $sha"
        docker image prune --all --force --filter "until=168h" > /dev/null
        find "$HOME/backups" -name '*.dump' -mtime +7 -delete
        return 0
    fi

    echo "$sha did not come up healthy; rolling back to $previous" >&2
    if ! roll_back "$previous" "$revision" "$dump"; then
        needs_manual_fix "$previous"
        return 2
    fi
    echo "Rolled back to $previous" >&2
    return 1
}

# Returns to the running commit, restoring the backup first if a migration ran since.
roll_back() {
    switch_back "$1" || return
    local current
    # A failed lookup must not read as a migration: the restore would erase writes for nothing.
    current=$(database_revision) || return
    if [[ $current != "$2" ]]; then
        echo "Restoring the database as it was before the migrations" >&2
        # --create drops and recreates the database, so tables a new migration added go too.
        if ! docker compose stop web scheduler ||
            ! docker compose exec -T postgres pg_restore --username=postgres --dbname=postgres \
                --clean --create --exit-on-error < "$3"; then
            return 1
        fi
    fi
    start && healthy
}

needs_manual_fix() {
    echo "Returning to $1 failed: the instance needs a manual fix" >&2
}

# Checks out the commit and writes .env from the configuration secret, pinned to its images.
switch_to() {
    git checkout --quiet --detach "$1" &&
        (umask 077 && { gcloud secrets versions access latest --secret=whadio-env |
            grep -v '^IMAGE_TAG=' && echo "IMAGE_TAG=$1"; } > .env.next) &&
        mv .env.next .env &&
        docker compose config --quiet
}

switch_back() {
    git checkout --quiet --detach "$1" && rm -f .env.next && mv .env.previous .env
}

database_revision() {
    docker compose exec -T postgres psql --username=postgres --dbname=whadio --tuples-only \
        --no-align --command='SELECT version_num FROM alembic_version'
}

start() {
    docker compose up --detach --no-build --wait --wait-timeout 900 --remove-orphans
}

# Checks the public name through this host's own nginx: the certificate, the HTTPS port and web.
healthy() {
    local host
    host=$(sed -n 's|^WHADIO_PUBLIC_URL=https://\([^/]*\).*|\1|p' .env)
    curl --fail --silent --show-error --max-time 10 --retry 6 --retry-delay 5 --retry-all-errors \
        --resolve "$host:443:127.0.0.1" --output /dev/null "https://$host/health"
}

main "$@"; exit
