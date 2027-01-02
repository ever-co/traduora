#!/bin/sh
set -ex

# This Entrypoint used inside Docker Compose only

# A Unix socket (TR_DB_SOCKET_PATH, with TR_DB_SOCKET as an alias, or a slash-prefixed TR_DB_HOST) replaces the
# TCP endpoint, so there is no host:port to wait on: ./wait only checks TCP and the socket may be ready without one.
# A blank value (empty or whitespace only) counts as unset, as in config.ts, so a blank TR_DB_SOCKET_PATH still
# falls back to TR_DB_SOCKET.
is_blank() {
    case "$1" in
        *[![:space:]]*) return 1 ;;
        *) return 0 ;;
    esac
}
db_socket=''
if ! is_blank "${TR_DB_SOCKET_PATH:-}"; then
    db_socket="$TR_DB_SOCKET_PATH"
elif ! is_blank "${TR_DB_SOCKET:-}"; then
    db_socket="$TR_DB_SOCKET"
else
    case "${TR_DB_HOST:-}" in
        /*) db_socket="$TR_DB_HOST" ;;
        *) ;;
    esac
fi

# For SQLite, no need to wait for database server
if [ "$TR_DB_TYPE" = "better-sqlite3" ] || [ "$TR_DB_TYPE" = "sqlite3" ]; then
    echo "Using SQLite database, skipping database server wait..."
elif [ -n "$db_socket" ]; then
    echo "Using database Unix socket $db_socket, skipping database server wait..."
else
    # Use the API's port parser before waiting, including when the configured port is missing or malformed.
    db_port=$(node -p 'require("./src/utils/db-port.js").resolveDbPort(process.env.TR_DB_PORT, process.env.TR_DB_TYPE)')
    export WAIT_HOSTS="$TR_DB_HOST:$db_port"
    ./wait
fi

exec node src/main.js