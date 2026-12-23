# Software factory

Host program, agent code and one generic Docker image that turn a plain text request into a
reviewed branch in another repository. Agents are Claude Code sessions in containers. Start with
`README.md`, then `docs/architecture.md` (diagrams) and `docs/design.md`.

## Commands

Node 24 or newer and Docker. `just` lists every recipe.

```bash
just setup                         # npm ci, build the image, create .env
just test                          # prettier --check, tsc --noEmit, node --test (run before finishing)
just format
just target=<path|url> check <file>   # validate a request file, starts nothing
just target=<path|url> fake <file>    # free rehearsal with a scripted Claude
just target=<path|url> run <file>     # real run, costs plan usage
just db-up | db-psql | db-down        # Postgres; the host mirrors each run's board into it
```

The target repo comes from `--target` or `FACTORY_TARGET`. There is no default, on purpose.

## Layout

| Path | Role |
|---|---|
| `factory.ts`, `tui.ts` | host entry points: command line, terminal UI screen |
| `host/` | host side: run setup, Docker, delivery, commands, preflight, UI parts. Not copied into the image |
| `lib/` | shared code: board, target and settings (`target.ts`), request/PR helpers, `init`, `dblog.ts` (board to Postgres) |
| `agent/` | runs inside the agent container: runner, `bus` command, hooks, final report |
| `test/` | `node --test`; `fake-claude.ts` is the scripted agent used by `--fake` |
| `db/`, `compose.yaml` | Postgres: drizzle schema and migrations, `migrate.ts` runner |
| `settings/` | git-ignored per-target settings (`settings/<folder>-<hash>.json`) |
| `docs/` | architecture, design, Postgres, decisions, request format |
| `.claude/skills/` | `add-task` plans a request file, `ready-factory` drafts a target's settings |
| `examples/`, `templates/`, `scripts/` | sample requests and settings, PR template, measurements |

## Rules

- **Code is the source of truth.** If a doc and the code disagree, follow the code and say so.
- **Never start a live run** (`just run`, `init`, `watch`, `start` in real mode) without asking the
  user. It spends their plan limits. Rehearse with `--fake`.
- **Never commit or push** without explicit permission. Never add a `Co-Authored-By` or any AI
  attribution line to a commit.
- **Settings are trusted only from places an agent cannot write.** The factory's own
  `settings/<folder>-<hash>.json` comes first. Else `.factory/config.json` of a target is read with
  `git show <base>:...`, never from a working tree or an agent's branch. Do not weaken this.
- **Agents must not control their own gates.** The settings volume is read-only and root-owned, and
  `bus submit` and `bus approve` refuse changes under `.factory/`.
- **No project knowledge in the image.** A project's dependencies and environment come from its
  `.factory/config.json`, not from the Dockerfile.
- TypeScript runs directly on Node 24 (no build step). Keep `tsc --noEmit` clean.
- Rebuild the image (`just build`) after changing `lib/` or `agent/`. Host code does not need it.
- Delete nothing in `runs/`, `targets/` or Docker volumes you did not create. `clean` only removes
  volumes of collected runs.
- A new migration is a new file in `db/migrations/`, listed in `meta/_journal.json`. Never edit an applied one.

## Gotchas

- Run ids are UTC timestamps. `claimRunId` makes them unique across processes.
- A `--fake` run has no network, so the target's gates must work offline.
- `deliver: merge` merges with nobody reviewing. Do not use it unless the user asks.
