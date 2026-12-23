# Software factory

Give it a repository and a plain text request. Several Claude Code agents, each in its own
container, plan the work, build it, review each other's work and merge it into one branch.
Every agent is a senior engineer who covers backend, frontend, DevOps and QA.

The factory is its own repository and image. It works on any git repository, passed by URL or path,
that has settings (the gates): either a git-ignored `settings/<folder>-<hash>.json` in this repository or a
committed `.factory/config.json` in the target. See `docs/design.md`.

Documentation: `docs/architecture.md` (diagrams), `docs/erd.md` (database design), `docs/design.md`,
`docs/postgres.md`, `docs/request-format.md`.

Working on the factory itself? Project rules and layout for coding agents are in [`AGENTS.md`](AGENTS.md).

## Requirements

| Needed for | What |
|---|---|
| everything | Docker running, Node 24 or newer (`node -v`), git |
| a real run | `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`) or `ANTHROPIC_API_KEY` in `.env` |
| `deliver: pr` | the GitHub CLI, logged in (`gh auth login`) |
| logging runs to Postgres | `FACTORY_DB_PASSWORD` in `.env` (any value) |
| `just` recipes | [`just`](https://github.com/casey/just), optional |

## Set up

```bash
git clone <this repository> factory && cd factory
just setup                                 # npm ci, build the image, create .env
# or without just:  npm ci && node factory.ts build && cp .env.example .env

# edit .env:
#   CLAUDE_CODE_OAUTH_TOKEN=...            real runs only
#   FACTORY_DB_PASSWORD=...                only for the database
just db-up                                 # start Postgres and apply the migrations
```

Print where a target's settings file goes with `node factory.ts settings --target ~/Repos/my-project`.
Then give the factory settings for the repository you want it to work on. In Claude Code run
`/ready-factory ~/Repos/my-project`: it reads the repository, tests the gates on the host and writes
`settings/my-project-<hash>.json`. Or write the file by hand (see "The target repository").

## Quick start

```bash
T=~/Repos/my-project                       # the target repository, with at least one commit
node factory.ts --target $T check examples/health-check.txt   # validate, starts nothing
node factory.ts --target $T run examples/health-check.txt --fake    # free rehearsal
node factory.ts --target $T run examples/health-check.txt           # real run, costs plan usage
./scripts/watch-db.sh                      # in a second terminal: what the run logs to Postgres
node factory.ts status <run id>            # tasks, locks and messages of a run
node factory.ts collect <run id>           # local branch factory/<run id> in the target
```

The factory builds from the target's **committed** `HEAD`. Commit what the agents must see.

## Use

```bash
npm ci
node factory.ts build                      # the image: Claude Code, git, uv, Node, a browser
cp .env.example .env                       # add an API key or OAuth token

node factory.ts run request.txt --target ~/Repos/my-project
node factory.ts run request.txt --target https://github.com/me/my-project.git   # cloned into targets/
node factory.ts start --target ~/Repos/my-project    # terminal UI; or `watch`, then copy a .txt into inbox/
```

`FACTORY_TARGET` replaces `--target`. With neither, the command stops.

Add `--fake` to `run`, `watch` or `start` to rehearse the whole flow with a scripted stand-in for
Claude. It needs no credentials, has no network access and costs nothing. It ignores the request
text and only retitles the README, so do not merge its result. The target's gates still run,
without network, so they must work offline (dependencies already in the cache volume).

| Command | Effect |
|---|---|
| `build` | build the image |
| `run <file>... --target <t>` | run one request, or several in order |
| `init --target <t> [--try]` | Claude drafts `settings/<folder>-<hash>.json` from the target's CI and docs (up to $1 of plan usage). You review it. `--try` runs the gates once |
| `check <file> --target <t>` | validate a request file against the target's settings |
| `settings --target <t>` | print the path of the target's settings file in this repository |
| `watch --target <t>` / `start --target <t>` | run what is dropped into `inbox/` / the terminal UI |
| `status <run id>` | tasks, file locks and recent messages of a run |
| `collect <run id>` | create local branch `factory/<run id>` in the run's target |
| `pr <run id>` | push that branch and open a pull request to the base branch |
| `clean [--days N]` | remove old run volumes and purge old runs from the database |

`status`, `collect` and `pr` find the target in `runs/<run id>/target.json`, so they work from any
directory.

## The target repository

The settings, at least `gates`, come from the first of these that exists:

1. `settings/<folder>-<hash>.json` in the factory. Git ignores `settings/`, and no agent can
   reach it.
2. `.factory/config.json` committed to the target, read at the run's base commit.

```json
{
  "gates": ["cd backend && uv run python manage.py test"],
  "layout": ["backend", "frontend"],
  "env": { "DJANGO_DEBUG": "true" },
  "model": "claude-haiku-5-5",
  "budgetUsd": 5
}
```

An agent cannot weaken its own gates: it cannot write either place. `examples/inventory-api.factory-config.json` is a
complete example. All keys are in `docs/design.md`. The target's `CLAUDE.md` is what agents follow,
and its `.github/pull_request_template.md` (if any) fills the pull request.

Gates run in a Debian container with Node 24, git, uv and Chromium, with no Docker and no database
server. A gate that already fails on the untouched repository fails every task, so run them first.
In Claude Code, `/ready-factory <path>` does that and drafts the file.

## Request file

A few header lines, then the request in plain words, then an optional plan. Format, delivery modes
and planning ahead: `docs/request-format.md`. In Claude Code, `/add-task <description>` plans the
work and queues a request file, and `/ready-factory <path>` prepares a repository's settings.

## How a run works

1. The target's committed `HEAD` is bundled into a new Docker volume holding a bare "hub" repository
   and the shared board. Uncommitted changes are not included. The target's settings go into a
   second, read-only volume.
2. If the request file has no plan, one agent writes it. Agents then claim tasks whose
   dependencies are merged.
3. The author builds on `task/<id>` and runs `bus submit`, which rebases, runs the gates and
   hands the task to a peer.
4. The peer reviews and runs `bus approve` (rebase, gates, merge into `integration`) or
   `bus reject`.
5. A clean container reruns the gates, checks that every `layout` directory exists and writes
   `runs/<run id>/report.md`.

The image knows no project. A project's dependencies are installed by its gates through a cache
volume (`factory-cache`) shared by all containers, so only the first run downloads them. In a real
run the final verification container has network access, so npm and uv can install packages.

Defaults for model and limits are in `config.json`; the target's settings lay over them. Rebuild the
image after changing anything under `lib/` or `agent/`.

## How agents talk

- `bus post`, `bus inbox` and `bus wait` use a shared message log. A hook delivers new
  messages to a running session after each tool call.
- Editing a file locks it. A peer who tries to edit it is refused and told who holds it.
  Locks are released when the task is submitted.
- Merge conflicts are posted to everyone and sent back to the author to resolve.

## State and data

Agents use the board on the run volume. The host copies it into Postgres while the run is going and
once more at the end: the run, its agents, tasks, dependencies, claims, file locks and messages.
It is best effort. If the database is down, the run continues and prints `database log: ...`.

```bash
just db-up        # start Postgres, apply migrations     just db-status   # applied migrations
just db-psql      # SQL shell                            just db-down     # stop, keep data
```

Tables and rules: `docs/erd.md`. Running it, migrations, cleanup, backups and connecting DBeaver:
`docs/postgres.md`. Diagrams of a run: `docs/architecture.md`. Hub design: `docs/design.md`. The
decision on shared volume versus clone per agent: `docs/decisions/container-orchestration.md`.

## Troubleshooting

| Message | Cause and fix |
|---|---|
| `no settings for this target` | Create `settings/<folder>-<hash>.json` or commit `.factory/config.json`. Try `/ready-factory` |
| `set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN in factory/.env` | A real run needs a credential. `--fake` does not |
| `required variable FACTORY_DB_PASSWORD is missing` | Add `FACTORY_DB_PASSWORD=<any value>` to `.env` |
| `database log: ...` during a run | The mirror failed. The run is unaffected. Is `just db-up` done? |
| a task keeps failing on one gate | The gate fails on the untouched repo. Run it yourself, or remove it from the settings |
| the agents do not see my change | The run builds from the committed `HEAD`. Commit it |

## Safety limits

- Agents run with `--dangerously-skip-permissions`. The container is the boundary: no host
  directory is mounted, all Linux capabilities are dropped and the user is not root.
- Containers in a real run have unrestricted outbound network access and hold your credential
  in their environment. Only run requests and repositories you trust.
- Agents share one writable volume, so the board and gates guard against mistakes, not
  against a hostile agent. The settings volume is read-only and owned by root. Read the diff before
  merging.
- Commits carry no `Co-Authored-By` or AI attribution lines. A git hook strips them, and
  `submit`, `approve` and `collect` refuse any commit that still has one.
- Only `deliver: pr`, `deliver: merge` and the `pr` command push anything, and only the
  `factory/<run id>` branch. Nothing is pushed to the base branch directly. Only `deliver: merge`
  merges.
- Run volumes are removed by `clean` once they are older than `retentionDays` and their work is
  saved with `collect`. Remove one by hand with `docker volume rm factory-<run id>`.

## License

[MIT](LICENSE).
