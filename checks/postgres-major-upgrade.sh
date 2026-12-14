#!/usr/bin/env bash
# A database of the previous PostgreSQL major comes across the way docs/15 tells an operator to
# bring it: server stopped, dumped by the old major, restored into an empty directory of the new.
#
# An operator follows those steps once, against the only copy that matters, so they are walked here
# first. Three claims, and the first is what the procedure leans on:
#
#   - the new image REFUSES a directory holding the old cluster, so somebody who only swaps the
#     files gets a stopped database and not an empty one that looks like a fresh installation;
#   - the restored database is the same one, schema and rows, read by the same pg_dump on both sides;
#   - the server starts on it.
#
# Needs Docker and the runtime image, so it runs in CI's image job and not in `npm test`.
# Usage: checks/postgres-major-upgrade.sh <image>
set -euo pipefail

image="${1:?usage: $0 <runtime image>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

new="$(grep -oP 'image:\s*postgres:\K\d+' "$here/docker-compose.yml")"
old=$((new - 1))
port=5433
url="postgres://syncserver:upgrade@127.0.0.1:$port/syncserver"
work="$(mktemp -d)"

cleanup() {
    docker rm -f pg-upgrade-db pg-upgrade-server >/dev/null 2>&1 || true
    docker volume rm pg-upgrade-old pg-upgrade-new >/dev/null 2>&1 || true
    rm -rf "$work"
}
trap cleanup EXIT

fail() { echo "::error::$*" >&2; exit 1; }

# $1 major, $2 volume. Named like the compose service so the commands below read as the manual's.
run_db() {
    docker rm -f pg-upgrade-db >/dev/null 2>&1 || true
    docker run -d --name pg-upgrade-db -p "127.0.0.1:$port:5432" \
        -e POSTGRES_USER=syncserver -e POSTGRES_PASSWORD=upgrade -e POSTGRES_DB=syncserver \
        -v "$2:/var/lib/postgresql" "postgres:$1-alpine" >/dev/null
}

# Over TCP, not the socket: while the image initialises a cluster it runs a temporary server that
# answers on the socket only, and is about to be stopped.
wait_db() {
    for _ in $(seq 60); do
        docker exec pg-upgrade-db pg_isready -q -h 127.0.0.1 && return
        sleep 1
    done
    docker logs pg-upgrade-db >&2
    fail "PostgreSQL did not answer in 60s"
}

# Start the server, print what /health says, stop it again.
serve_once() {
    docker rm -f pg-upgrade-server >/dev/null 2>&1 || true
    docker run -d --name pg-upgrade-server --network host \
        -e DATABASE_URL="$url" -e SERVER_SECRET=ci-only-server-secret "$image" >/dev/null
    local body=''
    for _ in $(seq 60); do
        body="$(curl -fsS http://127.0.0.1:8080/health 2>/dev/null || true)"
        [ -n "$body" ] && break
        sleep 1
    done
    [ -n "$body" ] || { docker logs pg-upgrade-server >&2; fail "no answer from /health in 60s"; }
    docker stop pg-upgrade-server >/dev/null
    echo "$body"
}

# The whole database as text, by the image's own pg_dump on both sides. Comments name the server
# version and \restrict carries a random key, so neither can be compared.
contents() {
    docker run --rm --network host --entrypoint pg_dump "$image" -d "$url" \
        | grep -v -E '^(--|\\(un)?restrict )'
}

echo "== a PostgreSQL $old database, with the schema the server gave it"
run_db "$old" pg-upgrade-old
wait_db
serve_once >/dev/null
# A value no fresh installation has, so an empty database cannot pass for the one brought across.
docker exec pg-upgrade-db psql -U syncserver -d syncserver -q -v ON_ERROR_STOP=1 \
    -c 'UPDATE server_meta SET restore_epoch = 7'
contents > "$work/before.sql"
docker exec pg-upgrade-db pg_dump -U syncserver --format=custom syncserver > "$work/move.dump"

echo "== PostgreSQL $new refuses the directory PostgreSQL $old wrote"
run_db "$new" pg-upgrade-old
code="$(timeout 60 docker wait pg-upgrade-db)" || fail "PostgreSQL $new kept running on a $old cluster"
[ "$code" != 0 ] || fail "PostgreSQL $new exited 0 on a $old cluster instead of refusing"
docker logs pg-upgrade-db > "$work/refusal.log" 2>&1
grep -q 'there appears to be PostgreSQL data in' "$work/refusal.log" \
    || { cat "$work/refusal.log" >&2; fail "the refusal no longer says what docs/15 quotes"; }

echo "== restored into an empty directory of PostgreSQL $new"
run_db "$new" pg-upgrade-new
wait_db
docker exec -i pg-upgrade-db pg_restore -U syncserver -d syncserver --single-transaction \
    < "$work/move.dump"
contents > "$work/after.sql"
diff "$work/before.sql" "$work/after.sql" || fail "the restored database differs from the original"

health="$(serve_once)"
echo "$health"
grep -q '"status":"ok"' <<<"$health" || fail "the server is not healthy on the restored database"

echo "PostgreSQL $old -> $new: refused in place, restored whole, served"
