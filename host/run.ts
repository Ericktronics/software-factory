// One run from request file to verified result: volumes, agent containers, gates, delivery.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { newRequestId, syncRun, type RunInfo } from "../lib/dblog.ts";
import {
  describeTarget,
  factoryRoot,
  loadProjectConfig,
  runDir,
  saveRunTarget,
} from "../lib/target.ts";
import type { Config, Job } from "../lib/types.ts";
import { assertOnBase, collect, merge, openPr } from "./deliver.ts";
import {
  cacheArgs,
  configMount,
  docker,
  envArgs,
  LIMITS,
  mount,
  once,
  SANDBOX,
  writeConfigVolume,
} from "./docker.ts";
import { AUTH, IMAGE, loadEnv } from "./env.ts";
import { git } from "./git.ts";
import { parseRequest, publishes } from "./request.ts";
import { claimRunId } from "./run-id.ts";

export interface Flags {
  fake?: boolean | undefined;
  target?: string | undefined;
}

// A random sample, so runs are not always staffed by the first names in the list.
export function pickNames(
  names: string[],
  count: number,
  random = Math.random,
) {
  const pool = [...names];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j] as string, pool[i] as string];
  }
  return pool.slice(0, count);
}

interface AgentRun {
  id: string;
  job: Job;
  settings: Config;
  fake: boolean;
  cache: string[];
}

// Starts one agent container and streams its log to the screen and to runs/<id>/<agent>.log.
// Resolves when the container stops.
function startAgent(
  { id, job, settings, fake, cache }: AgentRun,
  agent: string,
  name: string,
) {
  const out = runDir(id);
  // "-e NAME" without a value keeps the credential out of the process list.
  const access = fake
    ? [
        "--network",
        "none",
        "-e",
        "CLAUDE_BIN=/opt/factory/test/fake-claude.ts",
        "-e",
        "FACTORY_POLL_MS=500",
      ]
    : AUTH.filter((key) => process.env[key]).flatMap((key) => ["-e", key]);
  if (job.model) access.push("-e", `FACTORY_MODEL=${job.model}`);
  docker([
    "run",
    "-d",
    "--name",
    name,
    ...SANDBOX,
    ...LIMITS,
    ...mount(id),
    ...configMount(id),
    ...envArgs(settings),
    ...cache,
    "-e",
    `FACTORY_AGENT=${agent}`,
    ...access,
    IMAGE,
  ]);
  const logs = spawn("docker", ["logs", "-f", name]);
  const sink = fs.createWriteStream(path.join(out, `${agent}.log`));
  for (const stream of [logs.stdout, logs.stderr]) {
    stream.on("data", (chunk) => {
      sink.write(chunk);
      process.stdout.write(chunk);
    });
  }
  return new Promise((resolve) => logs.on("close", resolve));
}

function verify({ id, settings, fake, cache }: AgentRun) {
  const out = runDir(id);
  // The final gates may need npm to install packages. This container gets no credential.
  const report = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      ...(fake ? ["--network", "none"] : []),
      ...SANDBOX,
      ...mount(id),
      ...configMount(id),
      ...envArgs(settings),
      ...cache,
      "-e",
      "FACTORY_AGENT=verifier",
      IMAGE,
      "node",
      "/opt/factory/agent/report.ts",
    ],
    { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
  );
  const reportFile = path.join(out, "report.md");
  fs.writeFileSync(reportFile, report.stdout + report.stderr);
  console.log(`\n${report.stdout.split("\n")[0]}\nreport: ${reportFile}`);
  return report;
}

export async function run(file: string, { fake = false, target }: Flags = {}) {
  const found = describeTarget(target);
  const settings = loadProjectConfig(found.dir, found.base);
  const job = parseRequest(fs.readFileSync(file, "utf8"), settings);
  loadEnv();
  if (!fake && !AUTH.some((name) => process.env[name]))
    throw new Error(`set ${AUTH.join(" or ")} in factory/.env`);
  // Find a missing GitHub login now, not after the run has been paid for.
  if (!fake && publishes(job.deliver))
    execFileSync("gh", ["auth", "status"], { stdio: "ignore" });
  if (!fake && job.deliver === "merge") assertOnBase(found);

  const id = claimRunId();
  const out = runDir(id);
  saveRunTarget(id, found);
  console.log(
    `run ${id}: ${job.agents} agents, budget $${job.budgetUsd}, target ${found.source} @ ${found.base.slice(0, 7)}${fake ? " (fake claude)" : ""}`,
  );

  // Agents start from the committed HEAD. Uncommitted and ignored files never leave the host.
  const base = path.join(out, "base.bundle");
  execFileSync("git", [
    "-C",
    found.dir,
    "bundle",
    "create",
    "--quiet",
    base,
    "HEAD",
  ]);
  // The settings came from found.base, so the code must come from the same commit.
  if (git(found.dir, "rev-parse", "HEAD").trim() !== found.base)
    throw new Error("the target's HEAD moved while the run was starting");
  docker(["volume", "create", `factory-${id}`]);
  writeConfigVolume(id, settings);
  const seed = {
    request: job.request,
    tasks: job.tasks,
    agents: job.agents,
    budgetUsd: job.budgetUsd,
    maxAttempts: settings.maxAttempts,
  };
  once(
    id,
    ["node", "/opt/factory/agent/init.ts"],
    { input: fs.readFileSync(base) },
    ["-e", `FACTORY_RUN=${JSON.stringify(seed)}`],
  );

  // A name identifies an agent everywhere: container, log file, messages and commits.
  const agents = pickNames(settings.agentNames, job.agents);
  const names = agents.map((agent) => `factory-${id}-${agent}`);
  const agentRun = { id, job, settings, fake, cache: cacheArgs() };
  // Mirror the board into Postgres while the agents work. Best effort: a warning, never a failure.
  const info: RunInfo = {
    id,
    source: found.source,
    base: found.base,
    baseBranch: found.baseBranch,
    settings,
    agents: job.agents,
    deliver: job.deliver,
    model: job.model,
    plan: job.tasks,
    names: agents,
    requestId: newRequestId(),
  };
  const composeFile = path.join(factoryRoot, "compose.yaml");
  let lastWarning = "";
  const warn = (message: string) => {
    if (message !== lastWarning) console.error(`database log: ${message}`);
    lastWarning = message;
  };
  const live = (file: string) => {
    for (const name of names) {
      try {
        return docker(["exec", name, "cat", `/run/factory/${file}`]);
      } catch {}
    }
    throw new Error("no agent container is running");
  };
  let poll: NodeJS.Timeout | undefined;
  // Runs however the agents end: finished, a failed start, or an interrupt. Containers go first,
  // so nothing keeps spending, then the database gets its final state from the volume.
  const cleanup = () => {
    clearInterval(poll);
    spawnSync("docker", ["rm", "-f", ...names]);
    syncRun(
      info,
      (file) => once(id, ["cat", `/run/factory/${file}`]),
      composeFile,
      true,
      warn,
    );
  };
  const stop = () => {
    cleanup();
    process.exit(130);
  };
  // "on", not "once": a second Ctrl-C must not kill the process halfway through the cleanup.
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const exits = names.map((name, i) =>
      startAgent(agentRun, agents[i] as string, name),
    );
    poll = setInterval(
      () => syncRun(info, live, composeFile, false, warn),
      5000,
    );
    await Promise.all(exits);
  } finally {
    cleanup();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }

  const report = verify(agentRun);
  // A rehearsal with the fake agent must never publish anything.
  if (publishes(job.deliver) && report.status === 0 && !fake) {
    const url = openPr(id);
    if (job.deliver === "merge") await merge(found, id, url);
  } else if (job.deliver === "branch" && report.status === 0) collect(id);
  else console.log(`bring the code over with: node factory.ts collect ${id}`);
  return report.status;
}

// Runs requests one after another, each starting from what the one before merged. Every file is
// checked first, and the chain stops at the first run that fails.
export async function chain(files: string[], flags: Flags) {
  if (!files.length)
    throw new Error("usage: run <request.txt> [more.txt ...] [--fake]");
  const found = describeTarget(flags.target);
  const settings = loadProjectConfig(found.dir, found.base);
  const jobs = files.map((file) =>
    parseRequest(fs.readFileSync(file, "utf8"), settings),
  );
  if (jobs.slice(0, -1).some((job) => job.deliver !== "merge")) {
    throw new Error(
      'to run several requests, all but the last need "deliver: merge"',
    );
  }
  for (const file of files) {
    const status = await run(file, flags);
    if (status !== 0) return status;
  }
  return 0;
}
