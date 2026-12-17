# Postgres

One long-lived Postgres container holds the factory's state history. It is shared by every run. The
host copies each run's board into it while the agents work (`lib/dblog.ts`, see `architecture.md`),
and the agents themselves still use the board on the run volume until the hub exists
(`design.md`). The tables are drawn in `erd.md`.

## Run it

```bash
cp .env.example .env                       # set FACTORY_DB_PASSWORD (any value)
docker compose up -d --wait db
docker compose run --rm migrate up         # create or upgrade the schema
docker compose run --rm migrate status
docker compose exec db psql -U factory -d factory
```

- The container is `restart: unless-stopped` and keeps its data in the named volume `factory_pgdata`.
  `docker compose down` keeps the data, and `docker compose down -v` deletes it.
- The network `internal` is a Docker `internal: true` network and nothing is published to the host.
  Only services that join it can connect: the hub and the orchestrator, once they exist. Agent
  containers are never attached. The host reaches the database through `docker compose exec`.
- The password comes from `.env`, which git ignores. Compose refuses to start without it, so no
  default password is ever committed.

## Migrations: drizzle

`db/schema.ts` is the source of truth. `drizzle-kit generate` turns a change there into a SQL file
under `db/migrations/`, and `db/migrate.ts` applies the files with drizzle's migrator. The migrator
runs in the `migrate` compose service (a `node:24-alpine` container with the repository mounted
read-only), because the database publishes no port.

```bash
docker compose run --rm migrate up        # apply what is pending (also: just db-up)
docker compose run --rm migrate status    # [x] applied, [ ] pending (also: just db-status)
```

- Applied migrations are recorded in `drizzle.__drizzle_migrations`. Drizzle has no `down`, so there
  is no rollback recipe. Undo a change with a new migration.
- Never edit a migration that has been applied. Add a new one: `npx drizzle-kit generate`, or
  `npx drizzle-kit generate --custom --name <name>` for hand-written SQL such as triggers.
- A migration only runs if it is listed in `db/migrations/meta/_journal.json`. `generate` does that.
  A file added by hand must be added to the journal, with a snapshot copied from the previous one.
- Triggers and functions cannot be declared in `schema.ts`. They live in custom migrations:
  `0001_triggers_and_purge.sql` is an empty placeholder that was applied before it was written, so
  the trigger and `purge_runs` are in `0002_triggers_and_purge_functions.sql`.

## Schema

`db/migrations/0000_initial_schema.sql`. Shapes follow `lib/types.ts`. The full diagram, with every
column and rule, is in `erd.md`.

| Table | Holds | Replaces |
|---|---|---|
| `requests` | the request text and its headers, plus an optional plan | the request file |
| `runs` | id, base commit, status, budget and spend, merged settings, message counter | `State` fields, `runs/<id>/` metadata |
| `tasks` | plan order, state, author, attempts, feedback, summary | `State.tasks` |
| `task_dependencies` | the `after` list; a trigger allows only earlier tasks | `Task.after` |
| `claims` | one session of plan, work or review, with allotment and cost; history is kept | `State.claims` |
| `file_locks` | path held by an agent; the primary key makes a second lock impossible | `State.locks` |
| `agents` | name, last heartbeat, message cursor, token hash | `State.agents`, `State.cursors` |
| `messages` | numbered per-run log | `messages.jsonl` |
| `merge_queue` | approved tasks waiting to merge, one merging at a time per run | new |
| `transcript_events` | every Claude stream-json event as `jsonb` | the agent log files |

Task states: `open`, `claimed`, `review`, `reviewing`, `done`, `failed` and the new `conflict`. A
`conflict` task goes back to its author, who resolves it and submits again.

Rules the database enforces, so a bug in the hub cannot break them: one open claim per agent, one
planner per run, one open claim per task, one lock per path, one open merge entry per task, one
merge at a time per run, dependencies only on earlier tasks, and a finished run always has a
`finished_at`. Each of these was checked with a statement that must fail.

Not indexed: `transcript_events.event`. Nothing queries inside events yet. Add a GIN index in a
later migration when something does.

## Data lifecycle

**Rule:** finished runs older than `retentionDays` (`config.json`, default 7) are deleted, and so
are their run volumes. This replaces the old rule "volumes are kept after a run", which kept them
forever.

```bash
node factory.ts clean              # uses retentionDays
node factory.ts clean --days 30
```

- `purge_runs(interval)` deletes the old finished runs. Every table above cascades from `runs`, so
  nothing is left behind. It also deletes requests older than the interval that never got a run.
  Unfinished runs are never touched.
- Run volumes `factory-<run id>` are removed when the run is older than the limit **and** its work is
  safe in `runs/<id>/result.bundle` (made by `collect`). A run that was never collected keeps its
  volume, because that volume is the only copy of its work, and `clean` says so. A volume still in
  use is kept.
- When the database is not running, `clean` only handles volumes and says so.
- Run output on the host (`runs/<id>/`) is small and is not deleted by `clean`.

## Backups

**Decision: none for local development.** Everything in the database describes runs whose results are
bundled to `runs/<id>/` on the host, and the request files are plain text.
Losing the database loses history and live state, not delivered code. A backup would also carry
transcripts, which can contain whatever an agent printed.

If this ever runs shared, add a nightly dump and drop it after the retention period:
`docker compose exec -T db pg_dump -U factory -Fc factory > backup.dump`. Restore with
`pg_restore` into an empty database, then `docker compose run --rm migrate status`. Not built, because nothing needs it yet.

## Connect with a database client (DBeaver, psql on the host)

The database publishes no port, on purpose. For local work add a git-ignored
`compose.override.yaml` that also puts `db` on a normal network and publishes it to loopback only:

```yaml
services:
  db:
    networks: [internal, host]
    ports:
      - "127.0.0.1:5432:5432"

networks:
  host: {}
```

Then `docker compose up -d db` and connect to host `127.0.0.1`, port `5432`, database `factory`,
user `factory`, and the password in `.env` (`FACTORY_DB_PASSWORD`). Delete the override file and run
`docker compose up -d db` to close the port. Agent containers are never on these networks.
