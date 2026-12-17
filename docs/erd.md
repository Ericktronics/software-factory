# Database design (ERD)

The schema of the factory database. The source of truth is `db/schema.ts`; the SQL is in
`db/migrations/`. This page is a reading aid: when it and the code disagree, the code wins.

A run mirrors its board into these tables from the host (`lib/dblog.ts`, see `architecture.md`).
Agent containers never connect to the database.

## Entity relationship diagram

```mermaid
erDiagram
    requests ||--o{ runs : "is attempted by"
    runs ||--o{ agents : "has"
    runs ||--o{ tasks : "plans"
    runs ||--o{ claims : "records"
    runs ||--o{ file_locks : "holds"
    runs ||--o{ messages : "logs"
    runs ||--o{ merge_queue : "queues"
    runs ||--o{ transcript_events : "captures"
    agents |o--o{ tasks : "authors"
    agents ||--o{ claims : "takes"
    agents ||--o{ file_locks : "holds"
    agents ||--o{ merge_queue : "approves"
    agents ||--o{ transcript_events : "emits"
    tasks ||--o{ task_dependencies : "waits through task_id"
    tasks ||--o{ task_dependencies : "is awaited through after_id"
    tasks |o--o{ claims : "is worked in"
    tasks ||--o{ merge_queue : "is merged by"
    claims |o--o{ transcript_events : "produces"

    requests {
        uuid id PK
        text target_source
        text body
        int agents "null means auto"
        numeric budget_usd
        text deliver "none, branch, pr or merge"
        text model
        jsonb plan "null or an array"
        timestamptz created_at
    }

    runs {
        text id PK "14 digit UTC timestamp"
        uuid request_id FK
        text base_sha "40 hex characters"
        text base_branch
        text status
        int expected_agents
        numeric budget_usd
        numeric spent_usd
        int max_attempts
        boolean planned
        int plan_attempts
        bigint message_seq
        jsonb settings "merged project settings"
        timestamptz started_at
        timestamptz finished_at "null while unfinished"
        timestamptz updated_at
    }

    agents {
        text run_id PK, FK
        text name PK
        text token_hash UK "SHA-256, never the token"
        timestamptz last_heartbeat_at
        bigint message_cursor
        timestamptz created_at
    }

    tasks {
        text run_id PK, FK
        text id PK
        int position UK "plan order, unique per run"
        text title
        text description
        text state
        text author FK "null until claimed"
        int attempts
        text_array feedback
        text summary
        timestamptz created_at
        timestamptz updated_at
    }

    task_dependencies {
        text run_id PK, FK
        text task_id PK, FK
        text after_id PK, FK "must be an earlier task"
    }

    claims {
        bigint id PK
        text run_id FK
        text agent FK
        text role "plan, work or review"
        text task_id FK "null only for plan"
        numeric allot_usd
        numeric cost_usd "null when unknown"
        timestamptz claimed_at
        timestamptz ended_at "null while open"
    }

    file_locks {
        text run_id PK, FK
        text path PK
        text agent FK
        timestamptz locked_at
    }

    messages {
        text run_id PK, FK
        bigint n PK "gapless per run"
        timestamptz at
        text sender
        text recipient
        text type
        text body
    }

    merge_queue {
        bigint id PK
        text run_id FK
        text task_id FK
        text approved_by FK
        text head_sha
        text status
        text result_sha "set only when merged"
        text error
        timestamptz enqueued_at
        timestamptz started_at
        timestamptz finished_at
    }

    transcript_events {
        bigint id PK
        text run_id FK
        text agent FK
        bigint claim_id FK "null allowed"
        timestamptz at
        text kind
        jsonb event "one stream-json event"
    }
```

Notes on the diagram:

- `agents`, `tasks`, `task_dependencies`, `file_locks` and `messages` have composite primary keys that
  start with `run_id`. Their foreign keys to each other are composite too: `(run_id, agent)` and
  `(run_id, task_id)`. The diagram draws them as one line each.
- Every table reaches `runs` and cascades from it. Deleting a run deletes all its rows.
- `claims`, `merge_queue` and `transcript_events` have a generated `id` as primary key. Their `run_id`
  and agent or task columns are still composite foreign keys, drawn as single lines.

## What each table holds

| Table | Holds | Written today |
|---|---|---|
| `requests` | the request text, headers and optional plan | yes |
| `runs` | id, base commit, status, budget and spend, merged settings, message counter | yes |
| `agents` | name, last heartbeat, message cursor, token hash | yes (no token yet) |
| `tasks` | plan order, state, author, attempts, feedback, summary | yes |
| `task_dependencies` | the `after` list of a task | yes |
| `claims` | one session of planning, work or review, with allotment and cost. History is kept | yes (cost stays null) |
| `file_locks` | a path held by an agent | yes |
| `messages` | the numbered per-run message log | yes |
| `merge_queue` | approved tasks waiting to merge | no, needs the hub |
| `transcript_events` | every Claude stream-json event as `jsonb` | no, needs a runner change |

## Rules the database enforces

| Table | Rule |
|---|---|
| `requests` | non-empty source, non-blank body, `agents` between 1 and 14, budget above 0, `deliver` is `none`, `branch`, `pr` or `merge`, `plan` is null or a JSON array |
| `runs` | id is 14 digits, `base_sha` is 40 hex characters, status is one of `starting`, `planning`, `running`, `success`, `incomplete`, `planning-failed`, `stopped-early`, `failed`, and `finished_at` is null exactly while the status is `starting`, `planning` or `running` |
| `agents` | name matches `^[a-z][a-z0-9-]*$`, token hash is unique |
| `tasks` | id matches `^[a-z0-9-]{1,40}$`, `(run_id, position)` is unique, state is one of `open`, `claimed`, `review`, `reviewing`, `done`, `failed`, `conflict` |
| `task_dependencies` | a task cannot wait on itself, and a trigger allows only earlier tasks, which rules out cycles |
| `claims` | role is `plan`, `work` or `review`, and `task_id` is null exactly for `plan`. `cost_usd` is set only once the claim has ended. One open claim per agent, one open plan per run, one open claim per task |
| `file_locks` | one lock per path per run |
| `messages` | `n` above 0, sender, recipient and type are non-empty |
| `merge_queue` | status is `queued`, `merging`, `merged`, `conflict` or `failed`, `result_sha` is set exactly when merged, one open entry per task, one merging entry per run |
| `transcript_events` | `event` is a JSON object |

## Functions and triggers

| Name | Kind | What it does |
|---|---|---|
| `task_dependencies_earlier_only` | trigger on `task_dependencies`, before insert or update | raises `check_violation` unless the awaited task has a lower `position` in the same run. It is checked when a dependency row is written, not when a position changes. Positions are fixed once the plan is recorded |
| `purge_runs(older_than interval)` | function | deletes finished runs older than the interval and requests older than the interval that never got a run. Returns `(runs_deleted, requests_deleted)`. Unfinished runs are never touched |

## Task lifecycle in the data

`tasks.state` follows the board's states plus `conflict`:

```mermaid
stateDiagram-v2
    [*] --> open
    open --> claimed: author claims
    claimed --> review: submit
    review --> reviewing: peer claims
    reviewing --> done: approve
    reviewing --> open: reject or gate failure
    reviewing --> conflict: merge conflict
    conflict --> claimed: author resolves
    claimed --> failed: maxAttempts reached
    done --> [*]
    failed --> [*]
```

The board in use today does not produce `conflict`; it returns a conflicted task to `open` and posts
a message. The state is in the schema for the hub (`design.md`).

## Looking at the data

With the database running (`just db-up`):

```bash
just db-psql                                  # a psql shell
./scripts/watch-db.sh                         # live view of the latest run
```

```sql
select id, status, spent_usd, finished_at from runs order by id desc limit 5;
select id, state, author from tasks where run_id = '<run id>' order by position;
select n, at, sender, type, body from messages where run_id = '<run id>' order by n;
select agent, role, task_id, claimed_at, ended_at from claims where run_id = '<run id>' order by id;
```

To use DBeaver, create a local `compose.override.yaml` that publishes `127.0.0.1:5432` (see
`postgres.md`), then connect to host `127.0.0.1`, port `5432`, database `factory`, user `factory`
and the password from `.env`.
