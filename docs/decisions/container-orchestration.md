# Decision: shared git volume or clone per agent

**Status: provisional.** Setup time and enforcement are measured. The 4-agent comparison is not
run: the card says it needs Agent Orchestration's hub API, because the file locks have to leave the
shared volume first, and it needs paid runs. Every claim below says whether it was **measured**,
read from **code**, or is **not measured**.

## Options

1. **Shared volume** (today). The hub repository and the board sit on one volume that every agent
   container writes to. Each session clones from that hub into its own container filesystem.
2. **Clone per agent.** Each agent clones from a git server run by the hub. Pre-receive rules let
   an agent push only its own `task/<id>` branch, and a merger service alone writes `integration`.
   - *Variant:* each agent clones into its own named volume, so its work survives a container crash.

## Criteria

| Criterion | 1. Shared volume | 2. Clone per agent |
|---|---|---|
| **Enforcement**: can an agent move `integration`, overwrite another agent's branch or change the hub's hooks? | **Yes to all four. Measured**, see below. | No, by design: agents get the git protocol and nothing else. **Not built, not tested.** "Its own branch" needs an authenticated identity: git over HTTP behind the hub with the per-agent token (`docs/design.md`), and the hook reading the user. This is the one thing that must be proven in a prototype. |
| **Merge conflicts detected and routed back** | Detected in the agent container: `bus submit` rebases on `origin/integration`, `bus approve` rebases again. A conflict is posted to everyone and the task returns to its author. **Observed** in a fake run: a deliberate README conflict went back to its author and was resolved. | Detected by the merger when it takes a queue entry. It sets `merge_queue.status` and the task to `conflict`, and posts to the author. Same outcome, one place instead of every agent. **Not built.** |
| **Setup time per agent** | **Measured**, below. | **Measured**, below. |
| **Work lost when a container crashes mid-task** | **Code:** a session clones into the container's own filesystem and pushes only at `bus submit`. A crash loses everything since the session started, up to `sessionTimeoutMinutes` (30). Pushed `task/<id>` branches survive on the volume. The claim is released after 90 s and the task retried with `attempts + 1`. **Not measured.** | Same as option 1. With the variant the clone survives, but only if the runner reuses its directory instead of cloning fresh each session. **Not measured.** |
| **Git errors and retries with 4 agents pushing in parallel** | **Not measured.** Code: each `task/<id>` has one author. `integration` is pushed without force and `approve` retries 3 times. | **Not measured.** One merger removes contention on `integration`. |
| **Agents later on more than one host** | No. The volume is local to one Docker host, and every agent must mount it. | Yes. An agent needs network access to the hub only. **Reasoned, not tested.** |
| **Effort to build and maintain, cleanup after runs** | None to build. One volume per run, removed by `clean`. | Real work: authenticated git endpoint, pre-receive hook, merger service, runner change (clone by URL), and a volume per agent to clean up. The merger and merge queue are part of the hub anyway. A service to keep running. |

## Measurements

Machine: Apple silicon Mac, Docker Desktop, the `software-factory` image, the inventory API as the
project (580 KB repository, `frontend/` with npm, `backend/` with uv). Script:
`scripts/measure-setup.sh`, run three times. Wall time in milliseconds. The enforcement lines of the
first run printed the exit status of a pipe, not of git, so only the last two runs count for them.

| Step | Result |
|---|---|
| `git clone` from the hub on a local path (option 1) | 47, 47, 52 |
| `git clone` over `git://` from a server in the same container (option 2) | 97, 103, 107 |
| `npm ci`, empty cache | 12 520, 10 007, 16 413 |
| `npm ci`, warm cache | 3 122, 3 122, 3 041 |
| `uv sync`, empty cache | 9 942, 12 117, 9 639 |
| `uv sync`, warm cache | 393, 356, 367 |

What this says:

- Cloning costs tens of milliseconds either way. The server adds about 50 ms. That is noise next to the
  install.
- Installing dependencies is the setup cost, 10 to 16 seconds cold and 3 seconds warm. It is the same
  under both options. The shared cache volume decides setup time, and the cache works under option 1
  today. Option 2 does not change it.
- Limits: one machine, loopback for the server, and a shared cache that is **read-write**, as the
  factory uses it today. A **read-only** shared cache, which the card also asks about, was not
  measured. A server in another container, and a clone into a named volume, were not measured.

Enforcement, option 1, as the `engineer` user the agents run as, against a hub repository they can
write to. Each line shows the real exit status of the command:

| Action | Result |
|---|---|
| push to its own `task/mine` | allowed (expected) |
| `git push --force` to `integration` | **allowed** |
| force-push over another branch | **allowed** |
| write `hooks/pre-receive` in the hub | **allowed** |

So today the board and the gates protect against mistakes only. The README already says so.

## Recommendation

**Move to clone per agent, with the named-volume variant, when the hub is built, and not before.**

- The measured cost of a clone is about 50 ms and the install cost does not change. Nothing measured
  speaks against option 2.
- The measured benefit is real: on the shared volume an agent can do all four things the card lists.
  Option 2 is the only one that can refuse them.
- The hub already needs a merger and a merge queue (`db/migrations/`), so the main extra piece is
  the authenticated git endpoint.
- Do not build it now. It needs the hub, and the shared volume is acceptable while one person runs
  the factory on their own repositories and requests.

**The condition that decides when:** switch before the factory takes requests or repositories from
anyone but its owner, for example other teams or untrusted input, or before agents run on more than
one host. Until then option 1 is acceptable.

**What would reverse this:** a prototype that cannot make the git endpoint refuse a push to
`integration` or to another agent's branch, which is what option 2 exists for. Or a 4-agent run that
shows clone setup or git errors costing more than they save.

## Still to do to close this card

Needs Agent Orchestration's hub API and paid runs, so it waits for approval of the cost
(`examples/fullstack.txt` alone has a budget of 30 dollars):

1. Run `examples/fullstack.txt`, then a Meridian-sized request, under both options with 4 agents.
2. Include one deliberate conflict and one container killed mid-task.
3. Record wall time, cost, setup time per agent and git errors. Measure a read-only cache too.

## Implementation card to create if the answer stays "clones"

> **Git server and clone per agent.** Add a git HTTP endpoint to the hub, authenticated with the
> per-agent token. A pre-receive hook allows an agent to push only `task/<its task id>`, refuses
> deletes and non-fast-forwards, and refuses `integration`. A merger service takes `merge_queue`
> entries, merges them into `integration` and sets `conflict` on failure. The runner clones by URL
> into a per-agent named volume and reuses it across sessions. `clean` removes those volumes.
> Done when a prototype agent fails all four enforcement checks in this note, and the 4-agent
> comparison is recorded here. Blocked by: Agent Orchestration.
