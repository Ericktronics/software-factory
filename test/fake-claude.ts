#!/usr/bin/env node
// Scripted stand-in for the claude CLI. It drives the real bus, hook and git flow for free.
// Two tasks edit the same README line, which forces a lock collision and a merge conflict.
import {
  execFileSync,
  spawnSync,
  type SpawnSyncReturns,
} from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const {
  FACTORY_ROLE: role,
  FACTORY_TASK: task = "",
  FACTORY_AGENT: agent,
  FACTORY_REPO: repo = "",
} = process.env;
const agentDir = path.join(import.meta.dirname, "..", "agent");
const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8" });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (text: string) =>
  console.log(
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text }] },
    }),
  );
const show = (label: string, run: SpawnSyncReturns<string>) =>
  say(`${label}: exit ${run.status} ${(run.stdout + run.stderr).trim()}`);
const bus = (...args: string[]) =>
  spawnSync(process.execPath, [path.join(agentDir, "bus.ts"), ...args], {
    encoding: "utf8",
  });
const hook = (event: string, file: string) =>
  spawnSync(process.execPath, [path.join(agentDir, "hook.ts")], {
    encoding: "utf8",
    input: JSON.stringify({
      hook_event_name: event,
      tool_input: { file_path: file },
    }),
  });

function rewriteReadme(change: (text: string) => string) {
  fs.writeFileSync("README.md", change(fs.readFileSync("README.md", "utf8")));
}

if (role === "plan") {
  fs.writeFileSync(
    "/tmp/plan.json",
    JSON.stringify(
      ["alpha", "beta"].map((id) => ({
        id,
        title: `retitle README (${id})`,
        description: "change line 1 of README.md",
      })),
    ),
  );
  show("plan", bus("plan", "/tmp/plan.json"));
} else if (role === "review") {
  show("approve", bus("approve", `fake review by ${agent}`));
} else {
  const readme = path.join(repo, "README.md");
  bus("post", `building ${task}, touching README.md`);
  show("lock hook", hook("PreToolUse", readme));
  await sleep(2000);
  show("message hook", hook("PostToolUse", readme));
  // Writes even if the hook refused, to exercise the git conflict path behind the lock.
  // A task that was sent back already carries a title, so each attempt has to differ.
  rewriteReadme((text) =>
    text.replace(/^.*/, (line) =>
      line.endsWith(task) ? `${line} (rework)` : `# Inventory API ${task}`,
    ),
  );
  git(
    "commit",
    "-qam",
    `docs: retitle (${task})\n\nCo-Authored-By: Claude <noreply@anthropic.com>`,
  );
  const first = bus("submit", `retitled for ${task}`);
  show("submit", first);
  if (first.status === 2) {
    // A reworked branch has several commits, and the rebase can stop on each one.
    for (let step = 1; step <= 5; step += 1) {
      rewriteReadme((text) =>
        text.replace(
          /^<<<<<<<[\s\S]*?^>>>>>>>.*$/m,
          `# Inventory API ${task} (resolved ${step})`,
        ),
      );
      git("add", "README.md");
      const next = spawnSync("git", ["rebase", "--continue"], {
        env: { ...process.env, GIT_EDITOR: "true" },
      });
      if (next.status === 0) break;
    }
    show("resubmit", bus("submit", `retitled for ${task} after conflict`));
  }
}
console.log(
  JSON.stringify({
    type: "result",
    result: `fake ${role} done`,
    total_cost_usd: 0,
  }),
);
