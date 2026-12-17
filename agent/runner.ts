// One of these runs in each container: claim work, run a Claude session on it, repeat.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { claimNext, endClaim, findTask, outcome } from "../lib/board.ts";
import { board, config, format } from "./bus.ts";
import { required } from "../lib/env.ts";
import type { Claim } from "../lib/types.ts";

const env = process.env;
const agent = required("FACTORY_AGENT");
const here = import.meta.dirname;
const settings = config();
const log = (text: string) =>
  console.log(`${new Date().toISOString()} ${agent} ${text}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Each session gets a fresh clone, so nothing half-finished leaks into the next one.
function checkout(claim: Claim, session: number) {
  const repo = path.join(required("FACTORY_WORK"), `${agent}-${session}`);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  execFileSync("git", [
    "clone",
    "--quiet",
    path.join(required("FACTORY_DIR"), "hub.git"),
    repo,
  ]);
  git("config", "user.name", `factory ${agent}`);
  git("config", "user.email", `${agent}@factory.invalid`);
  git("config", "core.hooksPath", path.join(here, "git-hooks"));
  if (claim.role === "review") {
    git("checkout", "--quiet", "-b", "review", `origin/task/${claim.task}`);
  } else if (claim.task) {
    // A task that was sent back continues from its earlier branch.
    const earlier = git(
      "branch",
      "-r",
      "--list",
      `origin/task/${claim.task}`,
    ).trim();
    git(
      "checkout",
      "--quiet",
      "-b",
      `task/${claim.task}`,
      earlier ? `origin/task/${claim.task}` : "origin/integration",
    );
  }
  return repo;
}

function prompt(claim: Claim) {
  const state = board().read();
  const history =
    board().messages().slice(-25).map(format).join("\n") || "none";
  const layout = settings.layout.length
    ? `Expected repository layout: ${settings.layout.map((d) => `${d}/`).join(", ")}. The final check fails if one is missing.\n\n`
    : "";
  const head = `You are ${agent}. Overall request:\n${state.request}\n\n${layout}Recent team messages:\n${history}\n`;
  if (claim.role === "plan") {
    return `${head}
ROLE: plan. Read the code, then split the request into 1-6 small tasks that peers can build in parallel.
Keep work that edits the same files in one task, or order the tasks with "after".
Write a JSON array to /tmp/plan.json:
[{"id":"kebab-id","title":"...","description":"scope, files, acceptance checks","after":[]}]
"after" may only name tasks listed earlier. Then run: bus plan /tmp/plan.json
Do not change the repository.`;
  }
  const task = findTask(state, claim.task);
  const detail = `Task ${task.id}: ${task.title}\n${task.description}\n`;
  if (claim.role === "review") {
    return `${head}
ROLE: review (QA hat). ${detail}Author: ${task.author}. Author's summary: ${task.summary}
Review "git diff origin/integration...HEAD": correctness, tests, security and the repository CLAUDE.md.
Reading the diff is not enough to approve. Run the tests that cover the change; for a visible UI
change, take screenshots and open them. Your approve note must say what you ran and what you saw.
Finish with exactly one of: bus approve "<note>"   or   bus reject "<specific changes needed>"`;
  }
  const feedback = task.feedback.length
    ? `Earlier feedback to address:\n- ${task.feedback.join("\n- ")}\n`
    : "";
  return `${head}
ROLE: build. ${detail}${feedback}You are on branch task/${task.id}.
Implement it with tests, commit, then run: bus submit "<one line summary>"
If it reports a conflict or a failed gate, fix that and submit again.`;
}

interface ClaudeEvent {
  type?: string;
  subtype?: string;
  result?: string;
  total_cost_usd?: number;
  message?: {
    content?: { type: string; text?: string; name?: string; input?: object }[];
  };
}

function runClaude(claim: Claim, repo: string) {
  const args = [
    "-p",
    prompt(claim),
    "--append-system-prompt",
    fs.readFileSync(path.join(here, "engineer.md"), "utf8"),
    "--settings",
    path.join(here, "settings.json"),
    "--model",
    env.FACTORY_MODEL || settings.model,
    // Every loaded tool definition costs input tokens on every turn.
    "--tools",
    "Bash,Read,Edit,Write",
    "--strict-mcp-config",
    "--max-budget-usd",
    claim.allotUsd.toFixed(2),
    "--output-format",
    "stream-json",
    "--verbose",
    "--dangerously-skip-permissions",
  ];
  const child = spawn(env.CLAUDE_BIN || "claude", args, {
    cwd: repo,
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...env,
      FACTORY_ROLE: claim.role,
      FACTORY_TASK: claim.task ?? "",
      FACTORY_REPO: repo,
    },
  });
  const timer = setTimeout(
    () => child.kill("SIGKILL"),
    settings.sessionTimeoutMinutes * 60_000,
  );
  let costUsd: number | null = null;
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    let event: ClaudeEvent;
    try {
      event = JSON.parse(line);
    } catch {
      return log(line);
    }
    if (event.type === "result") {
      costUsd = event.total_cost_usd ?? null;
      log(`result: ${String(event.result ?? event.subtype).slice(0, 500)}`);
    } else if (event.type === "assistant") {
      for (const block of event.message?.content ?? []) {
        if (block.type === "text") log((block.text ?? "").slice(0, 500));
        if (block.type === "tool_use") {
          log(
            `tool ${block.name} ${JSON.stringify(block.input).slice(0, 200)}`,
          );
        }
      }
    }
  });
  return new Promise<number | null>((resolve) => {
    child.on("error", (error) =>
      log(`could not start claude: ${error.message}`),
    );
    child.on("close", (code) => {
      clearTimeout(timer);
      log(`session exited with ${code}`);
      resolve(costUsd);
    });
  });
}

const beat = () =>
  board().transaction((state) => {
    state.agents[agent] = Date.now();
  });
beat();
setInterval(beat, 10_000).unref();

let session = 0;
for (;;) {
  const { claim, stop } = board().transaction((state, say) => {
    const next = claimNext(state, agent, settings.sessionBudgetUsd, say);
    if (next) return { claim: next };
    const idle = Object.keys(state.claims).length === 0;
    const broke = idle && state.budgetUsd - state.spentUsd < 0.1;
    return { stop: outcome(state) ?? (broke ? "budget exhausted" : null) };
  });
  if (stop) {
    log(`stopping: ${stop}`);
    break;
  }
  if (!claim) {
    await sleep(Number(env.FACTORY_POLL_MS || 3000));
    continue;
  }
  log(`claimed ${claim.role} ${claim.task ?? ""}`);
  let costUsd: number | null = null;
  try {
    const repo = checkout(claim, ++session);
    costUsd = await runClaude(claim, repo);
  } catch (error) {
    log(`session failed: ${error instanceof Error ? error.message : error}`);
    costUsd = 0;
  }
  board().transaction((state, say) => endClaim(state, agent, costUsd, say));
}
