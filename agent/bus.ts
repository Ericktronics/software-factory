#!/usr/bin/env node
// The command agents use to talk to each other and to move work through the board.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { ATTRIBUTION } from "../lib/attribution.ts";
import {
  findTask,
  lockFiles,
  openBoard,
  releaseLocks,
  setPlan,
} from "../lib/board.ts";
import { required } from "../lib/env.ts";
import type { Config, Message, Role } from "../lib/types.ts";

const env = process.env;
// Read when used, so that importing this module needs no environment.
const agent = () => required("FACTORY_AGENT");
export const board = () => openBoard(required("FACTORY_DIR"));
export const config = (): Config =>
  JSON.parse(fs.readFileSync(required("FACTORY_CONFIG"), "utf8"));

const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8" }).trim();
const tryGit = (...args: string[]) =>
  spawnSync("git", args, { encoding: "utf8" });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class BusError extends Error {
  readonly code: number;

  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

export function unread(name: string) {
  const shared = board();
  return shared.transaction((state) => {
    const cursor = state.cursors[name] ?? 0;
    state.cursors[name] = state.seq;
    return shared
      .messages()
      .filter(
        (m) => m.n > cursor && m.from !== name && ["all", name].includes(m.to),
      );
  });
}

export const format = (m: Message) =>
  `[${m.at.slice(11, 19)}] ${m.from} -> ${m.to} (${m.type}): ${m.text}`;

const post = (text: string, to = "all", type = "update") =>
  board().transaction((_state, say) => say(agent(), text, to, type));

function requireRole(role: Role) {
  if (env.FACTORY_ROLE !== role)
    throw new BusError(`only a ${role} session can do this`);
}

// Gates are written relative to the repository root, wherever the agent happens to be.
export function runGates(gates: string[]) {
  const cwd = git("rev-parse", "--show-toplevel");
  for (const command of gates) {
    const run = spawnSync("sh", ["-c", command], {
      cwd,
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024,
    });
    if (run.status !== 0)
      return { command, output: `${run.stdout}${run.stderr}`.slice(-4000) };
  }
  return null;
}

function assertCommitted() {
  if (git("status", "--porcelain"))
    throw new BusError("uncommitted changes: commit them first");
}

// The commit-msg hook can be skipped with --no-verify, so check again before code moves on.
function assertNoAttribution() {
  if (ATTRIBUTION.test(git("log", "--format=%B", "origin/integration..HEAD"))) {
    throw new BusError(
      "a commit message has a Co-Authored-By or attribution line: reword it without that line",
    );
  }
}

// The project's settings come from the commit the run started on. A change to them on an agent's
// branch would have no effect, so it is refused rather than left to look as if it worked.
export function assertNoProjectConfigChange() {
  const changed = git("diff", "--name-only", "origin/integration...HEAD")
    .split("\n")
    .filter((file) => file.startsWith(".factory/"));
  if (changed.length) {
    throw new BusError(
      `${changed.join(", ")}: the factory settings are fixed for the run. Revert these changes`,
    );
  }
}

// Rebases onto the latest integration branch. Returns the conflicting files, if any.
function rebaseOnIntegration() {
  git("fetch", "--quiet", "origin");
  const rebase = tryGit("rebase", "origin/integration");
  if (rebase.status === 0) return [];
  const files = git("diff", "--name-only", "--diff-filter=U")
    .split("\n")
    .filter(Boolean);
  if (!files.length) throw new BusError(`rebase failed: ${rebase.stderr}`);
  return files;
}

function submit(summary: string) {
  requireRole("work");
  const id = required("FACTORY_TASK");
  assertCommitted();
  const conflicts = rebaseOnIntegration();
  if (conflicts.length) {
    post(
      `merge conflict while submitting ${id}: ${conflicts.join(", ")}`,
      "all",
      "conflict",
    );
    throw new BusError(
      `rebase conflict in ${conflicts.join(", ")}. Resolve it, "git add" the files, ` +
        'run "GIT_EDITOR=true git rebase --continue" (repeat if it stops again), then submit.',
      2,
    );
  }
  if (git("rev-list", "--count", "origin/integration..HEAD") === "0") {
    throw new BusError("nothing to submit: no commits beyond integration");
  }
  assertNoAttribution();
  assertNoProjectConfigChange();
  const failure = runGates(config().gates);
  if (failure)
    throw new BusError(`gate failed: ${failure.command}\n${failure.output}`);
  // A task branch has one author at a time, so replacing it after a rebase is safe.
  git("push", "--quiet", "origin", `+HEAD:refs/heads/task/${id}`);
  board().transaction((state, say) => {
    Object.assign(findTask(state, id), { state: "review", summary });
    releaseLocks(state, agent());
    say(agent(), `submitted ${id} for review: ${summary}`, "all", "review");
  });
  return `${id} submitted for review`;
}

function sendBack(reason: string, type: string) {
  const id = required("FACTORY_TASK");
  return board().transaction((state, say) => {
    const task = findTask(state, id);
    task.feedback.push(reason);
    task.attempts += 1;
    task.state = task.attempts >= state.maxAttempts ? "failed" : "open";
    releaseLocks(state, agent());
    say(agent(), `sent ${id} back (${task.state}): ${reason}`, "all", type);
    return `${id} is now ${task.state}`;
  });
}

function approve(note: string) {
  requireRole("review");
  const id = required("FACTORY_TASK");
  assertCommitted();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const conflicts = rebaseOnIntegration();
    if (conflicts.length) {
      tryGit("rebase", "--abort");
      sendBack(
        `conflicts with integration in ${conflicts.join(", ")}; rebase and resolve`,
        "conflict",
      );
      throw new BusError(
        `conflict in ${conflicts.join(", ")}: task returned to its author`,
        2,
      );
    }
    assertNoAttribution();
    assertNoProjectConfigChange();
    const failure = runGates(config().gates);
    if (failure) {
      sendBack(
        `gate failed after merge: ${failure.command}\n${failure.output.slice(-1500)}`,
        "review",
      );
      throw new BusError(
        `gate failed: ${failure.command}: task returned to its author`,
      );
    }
    // No force here: a rejected push means a peer merged first, so rebase and check again.
    if (tryGit("push", "--quiet", "origin", "HEAD:integration").status === 0) {
      board().transaction((state, say) => {
        findTask(state, id).state = "done";
        releaseLocks(state, agent());
        say(agent(), `merged ${id} into integration: ${note}`, "all", "merged");
      });
      return `${id} merged`;
    }
  }
  throw new BusError("integration kept moving; run approve again");
}

type Command = (args: string[]) => string | Promise<string>;

const commands: Record<string, Command> = {
  status() {
    const state = board().read();
    const tasks = state.tasks.map(
      (t) =>
        `${t.id} [${t.state}] ${t.title}${t.author ? ` (${t.author})` : ""}`,
    );
    const locks = Object.entries(state.locks).map(
      ([file, owner]) => `${file} held by ${owner}`,
    );
    return [
      `you are ${agent()}`,
      "TASKS",
      ...tasks,
      "LOCKS",
      ...(locks.length ? locks : ["none"]),
    ].join("\n");
  },
  log: () =>
    board().messages().slice(-40).map(format).join("\n") || "no messages",
  inbox: () => unread(agent()).map(format).join("\n") || "no new messages",
  post(args) {
    const to = args[0] === "--to" ? args.splice(0, 2)[1] : "all";
    if (!to || !args.length)
      throw new BusError("usage: bus post [--to <peer name>] <text>");
    post(args.join(" "), to, to === "all" ? "update" : "direct");
    return "posted";
  },
  async wait([seconds = "60"]) {
    const wanted = Number.parseInt(seconds, 10);
    const limit = wanted > 0 ? Math.min(wanted, 90) : 60;
    const deadline = Date.now() + limit * 1000;
    while (Date.now() < deadline) {
      const news = unread(agent());
      if (news.length) return news.map(format).join("\n");
      await sleep(2000);
    }
    return "no reply yet";
  },
  lock(files) {
    const taken = board().transaction((state) =>
      lockFiles(state, agent(), files),
    );
    if (!taken.length) return `locked ${files.join(", ")}`;
    const detail = taken
      .map((t) => `${t.file} (held by ${t.owner})`)
      .join(", ");
    post(`wants files that are held: ${detail}`, "all", "conflict");
    throw new BusError(`not locked: ${detail}`, 2);
  },
  unlock(files) {
    board().transaction((state) => {
      for (const file of files)
        if (state.locks[file] === agent()) delete state.locks[file];
    });
    return "unlocked";
  },
  plan([file]) {
    requireRole("plan");
    if (!file) throw new BusError("usage: bus plan <file>");
    const tasks = JSON.parse(fs.readFileSync(file, "utf8"));
    board().transaction((state, say) => {
      setPlan(state, tasks);
      say(
        agent(),
        `plan ready: ${state.tasks.map((t) => t.id).join(", ")}`,
        "all",
        "plan",
      );
    });
    return "plan recorded";
  },
  submit: (args) => submit(args.join(" ") || "no summary"),
  approve: (args) => approve(args.join(" ") || "looks good"),
  reject(args) {
    requireRole("review");
    if (!args.length) throw new BusError("usage: bus reject <reason>");
    return sendBack(args.join(" "), "review");
  },
};

// realpath, because the container reaches this file through the /usr/local/bin/bus symlink.
if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === import.meta.filename
) {
  const [name = "", ...args] = process.argv.slice(2);
  try {
    const command = Object.hasOwn(commands, name) ? commands[name] : undefined;
    if (!command)
      throw new BusError(`commands: ${Object.keys(commands).join(", ")}`);
    console.log(await command(args));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = error instanceof BusError ? error.code : 1;
  }
}
