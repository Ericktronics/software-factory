# Architecture

How a run works today, and what is planned. For the reasoning behind it see `design.md`. The
database schema is in `erd.md`.

## System overview

What runs where. Solid arrows are what exists today. Agents have no route to Postgres.

```mermaid
flowchart LR
    you(["You"]) --> cli["Host: node factory.ts<br/>(Node 24, runs the TypeScript directly)"]

    subgraph factoryrepo ["Factory repo (git)"]
        code["factory.ts, tui.ts, host/, lib/, agent/"]
        settings[("settings/name-hash.json<br/>git-ignored")]
        env[(".env<br/>token, DB password")]
    end

    cli --- code
    cli -- "reads gates, layout, env" --> settings
    cli -- "reads credentials" --> env

    target[("Target repo<br/>on your disk or a URL")]
    cli -- "git bundle of HEAD" --> target

    subgraph docker ["Docker"]
        image["Image: Claude Code, git, uv, Node, browser"]
        runvol[("Volume factory-id<br/>hub.git, state.json, messages.jsonl")]
        cfgvol[("Volume factory-id-config<br/>read-only for agents")]
        agentc["Agent containers"]
        verifier["Verifier container"]
        subgraph internalnet ["internal network (no published ports)"]
            pg[("Postgres 17<br/>factory database")]
        end
    end

    cli -- "starts" --> agentc
    cli -- "starts" --> verifier
    agentc --- image
    agentc <--> runvol
    cfgvol -.-> agentc
    cli -- "reads the board every 5 s" --> runvol
    cli -- "writes with docker compose exec db psql" --> pg
    verifier --> report["runs/id/report.md"]
    cli -- "collect" --> branch["Local branch factory/id<br/>in the target"]
```

The host is the only writer to Postgres. `lib/dblog.ts` reads the board from the run volume and
writes it to the database, so the agents never need a database credential.

## A run

```mermaid
flowchart TD
    req["request.txt"] --> cli["node factory.ts run --target repo"]
    target[("Target repo<br/>code, CLAUDE.md")]
    settings[("Settings<br/>factory settings/name-hash.json,<br/>else target .factory/config.json<br/>at the base commit")]

    cli -- "1. read settings" --> settings
    target -- "git bundle of HEAD" --> run
    settings -- "merged settings" --> cfg

    cfg[("Volume factory-id-config<br/>gates, layout, env<br/>read-only, root-owned")]
    run[("Volume factory-id, shared by agents<br/>hub.git: integration, task/*<br/>board: state.json, messages.jsonl")]

    subgraph agents ["Agent containers (no host mounts, no capabilities, not root)"]
        a1["agent A<br/>Claude + bus"]
        a2["agent B<br/>Claude + bus"]
    end

    cfg -. "mounted read-only" .-> a1
    cfg -. "mounted read-only" .-> a2
    a1 <--> run
    a2 <--> run

    run --> ver["7. Verifier container<br/>clone integration, rerun all gates,<br/>check layout directories"]
    cfg -.-> ver
    ver --> report["runs/id/report.md"]
    ver -- "8. collect" --> branch["Target repo gets<br/>local branch factory/id"]
    branch -- "deliver: pr" --> pr["GitHub pull request"]
    pr --> you(["You review and merge"])
```

## What the agents do

```mermaid
sequenceDiagram
    participant P as Planner
    participant B as Board (volume)
    participant A as Author
    participant R as Reviewer
    participant H as hub.git

    P->>B: 2. bus plan (1 to 6 tasks, with after)
    A->>B: 3. claim a task whose dependencies are done
    A->>H: 4. build on task/id in a fresh clone
    A->>A: 5. bus submit: rebase onto integration, run gates
    A->>H: push task/id
    A->>B: task becomes review
    R->>B: 6. claim the review (never the author)
    R->>R: read the diff, run the tests
    alt approve
        R->>H: rebase, run gates, push integration
        R->>B: task becomes done
    else reject, gate failure or conflict
        R->>B: task returns to the author, attempts + 1
    end
```

## Task states

```mermaid
stateDiagram-v2
    [*] --> open
    open --> claimed: author claims
    claimed --> review: bus submit
    review --> reviewing: peer claims
    reviewing --> done: bus approve
    reviewing --> open: reject, gate failure or conflict
    claimed --> open: session ended, or 90 s silence
    reviewing --> review: session ended, or 90 s silence
    claimed --> failed: maxAttempts reached
    reviewing --> failed: maxAttempts reached
    done --> [*]
    failed --> [*]
```

A run ends as `success` when every task is `done`. It ends as `incomplete` when the rest of the
tasks depend on a `failed` one, and as `planning-failed` when no plan was recorded.

## Logging a run to Postgres

The host mirrors the board into the database while agents work. It is best effort: a database
failure prints one `database log: ...` line and never stops or fails a run.

```mermaid
sequenceDiagram
    participant H as Host (factory.ts)
    participant A as Agent container
    participant V as Run volume
    participant D as Postgres

    H->>A: start agent containers
    loop every 5 seconds while agents run
        H->>A: docker exec cat state.json and messages.jsonl
        A-->>H: board snapshot
        H->>D: psql: upsert run, agents, tasks, dependencies, claims, locks, messages
    end
    A->>V: agents exit
    H->>V: throwaway container: cat state.json and messages.jsonl
    V-->>H: final board
    H->>D: psql: same upsert, plus final status, finished_at, claims ended
```

- The snapshot goes in as one dollar-quoted JSON literal with a random tag, so agent-written text is
  never spliced into SQL.
- Messages use `on conflict do nothing`, so repeated syncs are safe. The board keeps only open
  claims, so a claim that disappears from the snapshot gets `ended_at`. Its `cost_usd` stays null.
- `transcript_events` and `merge_queue` are not written yet.

## Today and planned

```mermaid
flowchart LR
    subgraph now ["Now"]
        n1["agents"] --> n2[("board on the run volume")]
        n3["host mirror"] -.-> n2
        n3 --> n4[("Postgres: history and live view")]
    end
    subgraph planned ["Planned (design.md)"]
        p1["agents<br/>one token each"] --> p2["hub API"]
        p2 --> p3[("Postgres<br/>internal network")]
        p2 -.-> p4["git server<br/>only if clones are chosen"]
    end
```

Postgres and its schema exist (`postgres.md`, `erd.md`). Today the host copies the board into it
for history. The board on the run volume is still what the agents use. Agents will never get a
database credential.
