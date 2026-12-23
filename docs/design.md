# Factory design

This note is the overall design that the other cards build on. It separates what **exists today**
from what is **designed but not built**, so nobody has to guess which is which.

| Part | State |
|---|---|
| Standalone factory repo and image, target given by URL or path | built |
| Per-project settings: factory `settings/<name>-<hash>.json`, else the target's file at the base commit | built |
| Postgres schema, migrations, long-lived container on an internal network | built |
| Host mirror of each run's board into Postgres (`lib/dblog.ts`) | built, best effort |
| Hub service (coordination API) | designed here |
| Git server and clone per agent | decision pending, see `docs/decisions/container-orchestration.md` |
| Per-agent tokens | designed here |

## Two repositories

```text
factory repo (this one)               target repo (any project)
  factory.ts, tui.ts   host CLI         code
  host/                host modules
  agent/, lib/         run inside the   CLAUDE.md            how agents should work
                       agent container  .github/pull_request_template.md   optional
  Dockerfile           generic image    .factory/config.json  optional: gates, layout, env, limits
  compose.yaml, db/    Postgres         (used only when the factory has no settings for the target)
  settings/            git-ignored: gates, layout, env per target
  docs/, .claude/      design, /add-task, /ready-factory
```

The factory knows nothing about any project. The image holds Claude Code, git, uv, Node and a
browser. A project's dependencies are installed by that project's own gates, through a cache
volume shared by all containers.

`node factory.ts run <request.txt> --target <url|path>`:

- A **path** is used where it is, so a run starts from its committed `HEAD`.
- A **URL** is cloned once into `targets/` (ignored by git) and fetched on every run. The run starts
  from the remote's default branch.
- `FACTORY_TARGET` can replace `--target`. With neither, the command stops: there is no default
  repository, so the factory never works on itself by accident.
- The run records the target and the base commit in `runs/<id>/target.json`. `status`, `collect`,
  `pr` and the terminal UI read it from there, not from the shell's working directory.

## Project settings

A target's settings come from the first of these that exists:

1. `settings/<folder>-<hash>.json` in the factory repo. Git ignores the folder. No agent can
   reach it. `/ready-factory <path>` drafts one, or write it by hand.
2. `.factory/config.json` in the target, read at the base commit.

With neither, the run stops with `no settings for this target`. The `<hash>` is the first 8 hex
characters of the SHA-1 of the target's real path, so two folders with the same name never share a
file. `node factory.ts settings --target <path|url>` prints the exact path. The format is the same in
both places:

```json
{
  "gates": ["cd backend && uv run python manage.py test", "cd frontend && npm ci && npm test"],
  "layout": ["backend", "frontend", "bruno", "e2e"],
  "env": { "DJANGO_DEBUG": "true" },
  "model": "claude-haiku-5-5",
  "budgetUsd": 5
}
```

| Key | Meaning |
|---|---|
| `gates` | Required. Commands that must pass, run from the repository root. |
| `layout` | Directories the finished result must contain. Checked by the final verification, not at the start, because a request may be the one that creates them. Also told to the agents. |
| `env` | Extra environment for agent containers. Throwaway values only. `FACTORY_`, `ANTHROPIC_` and `CLAUDE_` names are refused. |
| `model`, `agents`, `maxAgents`, `maxAutoAgents`, `budgetUsd`, `sessionBudgetUsd`, `sessionTimeoutMinutes`, `maxAttempts` | Limits. They override the factory defaults in `config.json`. |

Unknown keys are errors, so a misspelt limit never silently falls back to a default. A request
file's own `model:`, `agents:` and `budget:` headers still override the project for one run.

### Agents cannot weaken the gates

The factory's own file is outside every agent container. A target's file is read with
`git show <base commit>:.factory/config.json`, never from a working tree or an agent's branch. The host merges them with the defaults and writes the result into a Docker
volume that is owned by root and mounted **read-only** at `/etc/factory` in every agent and
verifier container. Two more guards:

- `bus submit` and `bus approve` refuse a branch that changes anything under `.factory/`. The change
  would have no effect, and an error is clearer than a change that only looks as if it worked.
- Edits to the factory's own code are impossible for the same reason as before: it is owned by root
  in the image.

## Run flow today

1. The host resolves the target, reads its settings (see above) and bundles `HEAD`.
2. It creates a run volume with a bare hub repository and the board (`state.json`,
   `messages.jsonl`, a directory used as a mutex). Agents all mount this one volume.
3. Agents claim tasks, build on `task/<id>`, review each other and merge into `integration`.
4. A clean container reruns the gates, checks `layout` and writes `report.md`.
5. The host collects `integration` into a local branch, and optionally opens a pull request.

While steps 3 and 4 run, the host copies the board into Postgres every 5 seconds and once more at
the end (`architecture.md`). Agents are not involved.

## Hub service (designed, not built)

The shared volume makes every agent a writer of the board, the locks and the hub repository. The
hub replaces it with one service that is the only writer.

```text
host orchestrator ──► hub ◄── agent containers (one token each)
                       │
                       ▼
                    Postgres          (internal network: hub and orchestrator only)
```

- **Coordination API**, one endpoint per `bus` verb: `claim`, `plan`, `submit`, `approve`, `reject`,
  `post`, `inbox`, `lock`, `unlock`, `heartbeat`, `status`. `bus` becomes a thin HTTP client, so
  agent prompts and the Claude Code hooks do not change. Every state change is one SQL transaction
  over the tables in `db/migrations/`, which replaces the mutex directory.
- **Rules move into the hub.** Only a reviewer may approve, only the author may submit, a locked file
  cannot be locked twice. Today these are conventions inside `bus`, which an agent could bypass.
- **Merge queue.** `approve` enqueues; one merger works through the queue per run. A conflict sets
  the task to `conflict` and returns it to its author.
- **Transcripts.** The runner posts each stream-json event to the hub instead of keeping only a
  log file. They are stored as `jsonb` in `transcript_events`.
- **Git server**, only if `docs/decisions/container-orchestration.md` chooses clones: agents clone
  from the hub over HTTP and push to `task/<id>` only. Pre-receive rules refuse everything else.

### Networks

| Network | Members | Why |
|---|---|---|
| `internal` (Docker `internal: true`, no published ports) | Postgres, hub, orchestrator | Nothing outside can reach the database. |
| `agents` | hub, agent containers | Agents reach the hub and, in a real run, the Anthropic API and package registries. |

The hub sits on both and is the only bridge. `compose.yaml` defines `internal` today.

### Per-agent tokens and no database credentials in agents

- At start the orchestrator makes one random token per agent, stores only its SHA-256 in
  `agents.token_hash`, and passes the token in that container's environment.
- The hub resolves a request's token to `(run, agent)` and ignores any name in the body. An agent
  cannot post as a peer, approve its own task or touch another run.
- Tokens work only while the run is unfinished, and the run's end revokes them.
- Agent containers hold **no database credential and no route to Postgres**. The hub is the only
  database client. A leaked agent token reaches one run through the hub's rules, not the data.
- Still true after this design: an agent holds the Anthropic credential, and has outbound network in
  a real run. Run only requests and repositories you trust.

## Order of work

1. Postgres and its schema (done: `docs/postgres.md`).
2. Container Orchestration decision, which settles whether a git server is part of the hub.
3. Hub with the coordination API, then `bus` over HTTP, then transcripts.
4. Remove the board, the mutex and the shared-volume state from `lib/board.ts`.
