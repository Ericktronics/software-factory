---
name: add-task
description: Use when the user wants to add a task, feature or fix for a repository that the software factory works on, send or queue work to the factory, or write a request file for inbox/.
---

# Add a factory task

You plan the work in this session and write one request file. Factory agents run on a small
model and see only that file and the target repository's committed code.
`docs/request-format.md` documents the format.

## Steps

1. Find out which repository the work is for (a path or URL: the factory's `--target`). Read the
   code the request touches there, so every file and function you name exists. Read the target's
   `CLAUDE.md` and `.factory/config.json`: they say which commands are the gates.
2. Split the work into tasks and write a draft to a temporary file **outside** `inbox/`.
3. Check the draft with the factory's own parser, from the factory repository root (Node 24):

   ```bash
   node factory.ts check DRAFT.txt --target <url|path>
   ```

4. Show the user the draft and say that queuing it can start a live run that uses their plan
   limits. Ask before going on.
5. After a yes, move the draft to `inbox/<short-name>.txt` in the factory checkout. A running
   `watch` or `start` takes it within seconds, and runs it against the target that process was
   started with. Tell the user which target that is, and check it is the one you planned for.

## Request file

```text
agents: auto
budget: 5
deliver: pr

What the user wants, in plain words.

--- plan ---
[
  {"id": "kebab-id", "title": "...", "description": "...", "after": []}
]
```

`examples/planned.txt` is a complete small example.

Keep `deliver: pr`, so the result can be checked against the acceptance criteria before any
merge. `deliver: merge` merges with nobody reviewing; use it only if the user asks for it.

## Task rules

- `description` states the files to change, the approach, the decisions already made and the
  acceptance checks. The agent must not have to guess.
- Keep tasks small. Work that edits the same files is one task, or is ordered with `after`.
- `after` may name only earlier tasks. `id` is lowercase letters, digits and hyphens, 40 at most.
- Acceptance checks name commands from the target's `CLAUDE.md` or its gates. A step the gates do not
  run, such as regenerating a generated client, is named in the task.
- The run starts from the target's committed `HEAD`. Tell the user about uncommitted changes, or
  commits not on the base branch, that the task depends on or would carry along.
