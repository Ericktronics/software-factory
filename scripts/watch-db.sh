#!/bin/sh
# Live view of what the factory logged to Postgres. Ctrl-C to stop.
cd "$(dirname "$0")/.." || exit 1
while true; do
  clear
  docker compose exec -T db psql -U factory -d factory -c "select id, status, spent_usd, finished_at is not null as done from runs order by id desc limit 3" -c "select id, state, author from tasks where run_id = (select max(id) from runs) order by position" -c "select n, to_char(at, 'HH24:MI:SS') as at, sender, type, left(body, 90) as body from messages where run_id = (select max(id) from runs) order by n desc limit 15"
  sleep 2
done
