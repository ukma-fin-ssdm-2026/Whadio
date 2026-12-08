#!/bin/sh
# Gives each worker a broker user of its own. RabbitMQ stamps a message with the user that
# published it, so the web accepts transcription results only from the ASR worker and notes only
# from the notes worker. A worker may read and declare only its own job queue and declare the
# dead-letter queue; it reaches the results queue, which the web declares, only by publishing
# through the default exchange. Safe to run again.
set -eu

: "${RABBITMQ_ASR_PASSWORD:?set RABBITMQ_ASR_PASSWORD in .env}"
: "${RABBITMQ_NOTES_PASSWORD:?set RABBITMQ_NOTES_PASSWORD in .env}"

admin() {
    rabbitmqadmin --non-interactive "$@"
}

# $1 user, $2 password, $3 the queue it takes jobs from
declare_worker() {
    admin declare user --name "$1" --password "$2" --tags ""
    # Declaring a queue that dead-letters needs read on it and write on the default exchange.
    admin --vhost whadio declare permissions --username "$1" \
        --configure "^($3|processing\\.dead-letters)\$" \
        --read "^$3\$" \
        --write "^amq\\.default\$"
}

declare_worker whadio-asr "$RABBITMQ_ASR_PASSWORD" 'transcription\.requests'
declare_worker whadio-notes "$RABBITMQ_NOTES_PASSWORD" 'notes\.requests'
