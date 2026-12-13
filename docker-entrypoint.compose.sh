#!/bin/sh
set -ex

# This Entrypoint used inside Docker Compose only

# A Unix socket (TR_DB_SOCKET_PATH, with TR_DB_SOCKET as an alias, or a slash-prefixed TR_DB_HOST) replaces the
# TCP endpoint, so there is no host:port to wait on: ./wait only checks TCP and the socket may be ready without one.
db_socket="${TR_DB_SOCKET_PATH:-${TR_DB_SOCKET:-}}"
case "$db_socket" in
    *[![:space:]]*) ;;
    *) db_socket='' ;;
esac
if [ -z "$db_socket" ]; then
    case "$TR_DB_HOST" in
        /*) db_socket="$TR_DB_HOST" ;;
    esac
fi

# For SQLite, no need to wait for database server
if [ "$TR_DB_TYPE" = "better-sqlite3" ] || [ "$TR_DB_TYPE" = "sqlite3" ]; then
    echo "Using SQLite database, skipping database server wait..."
elif [ -n "$db_socket" ]; then
    echo "Using database Unix socket $db_socket, skipping database server wait..."
else
    # For other database types, wait for connection
    export WAIT_HOSTS=$TR_DB_HOST:$TR_DB_PORT
    ./wait
fi

exec node src/main.js