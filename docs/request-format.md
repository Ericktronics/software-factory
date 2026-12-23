# Request file

A request is a plain text file. Run it with `node factory.ts run <file> --target <url|path>`, or
drop it into `inbox/` while `watch` or `start` is running.

```text
agents: 2
budget: 5
deliver: pr

What you want built, in plain words.
```

All header lines are optional and come first. The target repository is not part of the file: it is
the `--target` flag or `FACTORY_TARGET`.

| Header | Meaning |
|---|---|
| `model` | Replaces the model for one run. Must be a Claude model id. |
| `agents` | 1 up to the project's `maxAgents`, or `auto`: as many as the plan can build at once, between 2 and `maxAutoAgents`. |
| `budget` | US dollar ceiling for the whole run. |
| `deliver` | `none`, `branch`, `pr` or `merge`. |

The defaults come from the factory's `config.json`, laid over by the target's
settings: `settings/<folder>-<hash>.json` in the factory (git ignores it), else the target's
committed `.factory/config.json`. A header overrides both.

## Delivery

If everything passes, `deliver: branch` creates the local branch `factory/<run id>` in the target,
and `deliver: pr` also pushes it and opens a pull request. Pull requests need the GitHub CLI
(`gh auth login`) on the host. The body fills the target's `.github/pull_request_template.md` at
the base commit, or the factory's `templates/pull_request_template.md` when there is none.
Containers never get GitHub access. A `--fake` run never opens one.

`deliver: merge` opens the pull request and merges it once the gates and the pull request's CI
checks pass, **with nobody reviewing the diff**. It merges with a plain `gh pr merge`, so branch rules such as a
required review still apply and make the merge fail. It only starts from a clean checkout
of the base branch that matches `origin/<base>`, and fast-forwards that checkout after merging.
Gates cannot judge design or whether every acceptance criterion was met.

When several files are given to `run`, all but the last need `deliver: merge`, and the chain stops at
the first run that fails.

## Planning ahead

Agents run on a small model. For better results, plan in your own Claude Code session with a
stronger model and append the plan to the request file. The factory then skips its planning
session. In Claude Code, `/add-task <description>` does this: it plans the work, checks the file and
asks before queuing it.

```text
--- plan ---
[{"id": "kebab-id", "title": "...", "description": "...", "after": []}]
```

Write each `description` so it can be followed without guessing: files to change, the approach,
decisions already made and acceptance checks. Keep tasks small. Tasks that edit the same files
belong together or must be ordered with `after`, which may only name earlier tasks. An `id` is
lowercase letters, digits and hyphens, 40 at most.

Check a file before queuing it:

```bash
node factory.ts check draft.txt --target <url|path>
```

It parses the file against the target's own settings and prints the result. It starts nothing.
