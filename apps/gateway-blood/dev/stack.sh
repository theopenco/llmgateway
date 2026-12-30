#!/usr/bin/env bash
# Native, isolated Postgres + Redis for the gateway benchmark. Usage: stack.sh up|down
# The first `up` also puts the schema and the seed into the database; that needs `pnpm install`.
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/stackvars.sh"
case "${1:-up}" in
up)
	mkdir -p "$BENCH_ROOT"
	if [ ! -d "$BENCH_ROOT/pg" ]; then
		initdb -D "$BENCH_ROOT/pg" -U postgres --auth=trust -E UTF8 --locale=C >"$BENCH_ROOT/initdb.log" 2>&1
	fi
	pg_ctl -D "$BENCH_ROOT/pg" status >/dev/null 2>&1 ||
		pg_ctl -w -D "$BENCH_ROOT/pg" -l "$BENCH_ROOT/pg.log" \
			-o "-p $PGPORT_BENCH -k /tmp -c listen_addresses=127.0.0.1 -c max_connections=300" start >/dev/null
	for name in db test; do
		psql -h 127.0.0.1 -p "$PGPORT_BENCH" -U postgres -tAc "select 1 from pg_database where datname='$name'" | grep -q 1 ||
			psql -h 127.0.0.1 -p "$PGPORT_BENCH" -U postgres -qc "create database $name"
	done
	for pair in "redis:$REDIS_PORT" "redis-storage:$STORAGE_REDIS_PORT"; do
		dir="$BENCH_ROOT/${pair%%:*}"
		port="${pair##*:}"
		mkdir -p "$dir"
		redis-cli -p "$port" ping >/dev/null 2>&1 ||
			redis-server --port "$port" --bind 127.0.0.1 --daemonize yes --dir "$dir" \
				--save '' --appendonly no --pidfile "$dir.pid" --logfile "$dir.log" >/dev/null
	done
	sleep 1
	pg_isready -h 127.0.0.1 -p "$PGPORT_BENCH"
	redis-cli -p "$REDIS_PORT" ping
	redis-cli -p "$STORAGE_REDIS_PORT" ping
	if [ "$(psql "$DATABASE_URL" -tAc "select to_regclass('public.user') is null")" = t ]; then
		echo "empty database: writing the schema and the seed, see $BENCH_ROOT/schema.log"
		(
			cd "$WT"
			[ -f packages/db/dist/seed.js ] || pnpm build:core
			pnpm push-dev
			pnpm seed
		) >"$BENCH_ROOT/schema.log" 2>&1 || {
			tail -20 "$BENCH_ROOT/schema.log" >&2
			exit 1
		}
	fi
	;;
down)
	redis-cli -p "$REDIS_PORT" shutdown nosave 2>/dev/null || true
	redis-cli -p "$STORAGE_REDIS_PORT" shutdown nosave 2>/dev/null || true
	pg_ctl -D "$BENCH_ROOT/pg" stop -m fast || true
	;;
esac
