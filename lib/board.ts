// Shared task board, message log and file locks. Every agent container mounts the
// same volume, so a directory used as a mutex is enough to serialise writes.
import fs from "node:fs";
import path from "node:path";
import type {
  Claim,
  Message,
  PlannedTask,
  RunSeed,
  Say,
  State,
  Task,
} from "./types.ts";

export const STALE_MS = 90_000;
const MUTEX_STALE_MS = 30_000;
const MIN_SESSION_USD = 0.1;

const sleep = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function openBoard(dir: string) {
  const stateFile = path.join(dir, "state.json");
  const logFile = path.join(dir, "messages.jsonl");
  const mutex = path.join(dir, "mutex");

  // Moves the stale mutex aside first: the rename is atomic, so only one waiter gets it. If what it
  // got turns out to be fresh (the holder changed in between), it is put back.
  // shortcut: a tiny window remains between the rename and the put-back, fine for a rare crash.
  function reap() {
    const grave = `${mutex}.stale-${process.pid}-${Date.now()}`;
    try {
      fs.renameSync(mutex, grave);
    } catch {
      return;
    }
    const moved = fs.statSync(grave, { throwIfNoEntry: false });
    if (moved && Date.now() - moved.mtimeMs <= MUTEX_STALE_MS) {
      try {
        fs.renameSync(grave, mutex);
        return;
      } catch {}
    }
    fs.rmSync(grave, { recursive: true, force: true });
  }

  function acquire() {
    for (;;) {
      try {
        fs.mkdirSync(mutex);
        return;
      } catch (error) {
        if (!(
          error instanceof Error &&
          "code" in error &&
          error.code === "EEXIST"
        ))
          throw error;
        const held = fs.statSync(mutex, { throwIfNoEntry: false });
        if (held && Date.now() - held.mtimeMs > MUTEX_STALE_MS) reap();
        else sleep(25);
      }
    }
  }

  const read = (): State => JSON.parse(fs.readFileSync(stateFile, "utf8"));

  function write(state: State) {
    fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(state, null, 2));
    fs.renameSync(`${stateFile}.tmp`, stateFile);
  }

  function messages(): Message[] {
    if (!fs.existsSync(logFile)) return [];
    return fs
      .readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }

  function append(
    state: State,
    from: string,
    text: string,
    to = "all",
    type = "update",
  ) {
    const message = {
      n: ++state.seq,
      at: new Date().toISOString(),
      from,
      to,
      type,
      text,
    };
    fs.appendFileSync(logFile, `${JSON.stringify(message)}\n`);
  }

  function transaction<T>(fn: (state: State, say: Say) => T): T {
    acquire();
    try {
      const state = read();
      const result = fn(state, (from, text, to, type) =>
        append(state, from, text, to, type),
      );
      write(state);
      return result;
    } finally {
      fs.rmdirSync(mutex);
    }
  }

  return { dir, read, write, messages, transaction };
}

export function initialState({
  request,
  agents,
  budgetUsd,
  maxAttempts,
}: RunSeed): State {
  return {
    request,
    budgetUsd,
    maxAttempts,
    expectedAgents: agents,
    spentUsd: 0,
    seq: 0,
    planned: false,
    planAttempts: 0,
    tasks: [],
    claims: {},
    locks: {},
    agents: {},
    cursors: {},
  };
}

export function findTask(state: State, id: string): Task {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) throw new Error(`unknown task ${id}`);
  return task;
}

export function releaseLocks(state: State, agent: string) {
  for (const [file, owner] of Object.entries(state.locks)) {
    if (owner === agent) delete state.locks[file];
  }
}

// Locks all the files or none of them. Returns the ones another agent already holds.
export function lockFiles(state: State, agent: string, files: string[]) {
  const taken = files.filter((f) => state.locks[f] && state.locks[f] !== agent);
  if (taken.length === 0) for (const f of files) state.locks[f] = agent;
  return taken.map((file) => ({ file, owner: state.locks[file] }));
}

export function setPlan(state: State, tasks: PlannedTask[]) {
  if (state.planned) throw new Error("plan already exists");
  if (!Array.isArray(tasks) || tasks.length === 0)
    throw new Error("plan must be a non-empty array");
  const ids = new Set<string>();
  state.tasks = tasks.map((t) => {
    if (!/^[a-z0-9-]{1,40}$/.test(t.id ?? ""))
      throw new Error(`bad task id: ${t.id}`);
    if (!t.title || !t.description)
      throw new Error(`task ${t.id} needs title and description`);
    if (ids.has(t.id)) throw new Error(`duplicate task id ${t.id}`);
    // "after" may only name earlier tasks, which rules out dependency cycles.
    for (const dep of t.after ?? []) {
      if (!ids.has(dep))
        throw new Error(
          `task ${t.id}: "after" must name an earlier task, got ${dep}`,
        );
    }
    ids.add(t.id);
    return {
      id: t.id,
      title: t.title,
      description: t.description,
      after: t.after ?? [],
      state: "open",
      author: null,
      attempts: 0,
      feedback: [],
      summary: null,
    };
  });
  state.planned = true;
}

function isBlocked(state: State, task: Task): boolean {
  return task.after.some((id) => {
    const dep = findTask(state, id);
    return dep.state === "failed" || isBlocked(state, dep);
  });
}

export function outcome(state: State) {
  if (!state.planned)
    return state.planAttempts >= state.maxAttempts ? "planning-failed" : null;
  if (state.tasks.every((t) => t.state === "done")) return "success";
  const settled = state.tasks.every(
    (t) => ["done", "failed"].includes(t.state) || isBlocked(state, t),
  );
  return settled ? "incomplete" : null;
}

// Ends a claim: charges the budget and, if the session did not finish its job, requeues it.
export function endClaim(
  state: State,
  agent: string,
  costUsd: number | null,
  say: Say,
) {
  const claim = state.claims[agent];
  if (!claim) return;
  delete state.claims[agent];
  // An unknown cost is charged as the full allotment, so the budget stays a hard ceiling.
  state.spentUsd += costUsd ?? claim.allotUsd;
  releaseLocks(state, agent);
  if (claim.role === "plan") {
    if (!state.planned) state.planAttempts += 1;
    return;
  }
  const task = findTask(state, claim.task);
  const unfinished = claim.role === "work" ? "claimed" : "reviewing";
  if (task.state !== unfinished) return;
  task.attempts += 1;
  const retry = claim.role === "work" ? "open" : "review";
  task.state = task.attempts >= state.maxAttempts ? "failed" : retry;
  say(
    agent,
    `${claim.role} session on ${task.id} ended without finishing; task is now ${task.state}`,
  );
}

export function claimNext(
  state: State,
  agent: string,
  sessionUsd: number,
  say: Say,
  now = Date.now(),
): Claim | null {
  state.agents[agent] = now;
  for (const other of Object.keys(state.claims)) {
    if (now - (state.agents[other] ?? 0) > STALE_MS)
      endClaim(state, other, null, say);
  }
  if (outcome(state)) return null;

  const reserved = Object.values(state.claims).reduce(
    (sum, c) => sum + c.allotUsd,
    0,
  );
  const left = state.budgetUsd - state.spentUsd - reserved;
  // Split what is left among the sessions that could start now, so the first one cannot take it
  // all. Never below the minimum, or a small remainder would be offered to nobody.
  const ready = state.tasks.filter(
    (t) =>
      t.state === "review" ||
      (t.state === "open" &&
        t.after.every((id) => findTask(state, id).state === "done")),
  ).length;
  const idle = state.expectedAgents - Object.keys(state.claims).length;
  const share = left / Math.max(1, Math.min(idle, ready));
  const allotUsd = Math.min(sessionUsd, left, Math.max(share, MIN_SESSION_USD));
  if (allotUsd < MIN_SESSION_USD) return null;
  const take = (claim: Claim) => (state.claims[agent] = claim);

  if (!state.planned) {
    const planning = Object.values(state.claims).some((c) => c.role === "plan");
    return planning ? null : take({ role: "plan", task: null, allotUsd });
  }

  // Authors review their own work only when no other engineer is around to do it.
  const others = Object.entries(state.agents).filter(
    ([name]) => name !== agent,
  );
  const alone =
    state.expectedAgents === 1 ||
    (others.length > 0 && others.every(([, seen]) => now - seen > STALE_MS));
  const review = state.tasks.find(
    (t) => t.state === "review" && (t.author !== agent || alone),
  );
  if (review) {
    review.state = "reviewing";
    say(agent, `reviewing ${review.id} (author ${review.author})`);
    return take({ role: "review", task: review.id, allotUsd });
  }

  const open = state.tasks.find(
    (t) =>
      t.state === "open" &&
      t.after.every((id) => findTask(state, id).state === "done"),
  );
  if (!open) return null;
  open.state = "claimed";
  open.author = agent;
  say(agent, `started ${open.id}: ${open.title}`);
  return take({ role: "work", task: open.id, allotUsd });
}
