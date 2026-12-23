// Host side of the factory: turns a plain text request into a run of agent containers.
import {
  execFileSync,
  spawn,
  spawnSync,
  type ExecFileSyncOptions,
} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { ATTRIBUTION } from "./lib/attribution.ts";
import { initialState, setPlan } from "./lib/board.ts";
import { newRequestId, syncRun, type RunInfo } from "./lib/dblog.ts";
import { INIT_PROMPT, parseDraft } from "./lib/init.ts";
import { renderPr, SECRET } from "./lib/pr.ts";
import {
  defaults,
  describeTarget,
  loadProjectConfig,
  loadRunTarget,
  mergeConfig,
  PROJECT_CONFIG,
  settingsFile,
  resolveTarget,
  runDir,
  saveRunTarget,
  type RunTarget,
} from "./lib/target.ts";
import type { Config, Delivery, Job, PlannedTask, State } from "./lib/types.ts";

const here = import.meta.dirname;
// Overridable, so that a change to the factory can be rehearsed without touching the live image.
const IMAGE = process.env.FACTORY_IMAGE || "software-factory";
const AUTH = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];
const config: Config = defaults();

// The repository a command works on. A run records it, and every later command on that run
// reads it back, so nothing depends on the shell's working directory.
let root = "";
let baseBranch = "main";
function useTarget(target: RunTarget) {
  root = target.dir;
  baseBranch = target.baseBranch;
}

// Text in, text out. A binary result (a git bundle) goes through dockerBytes instead.
const docker = (args: string[], options: ExecFileSyncOptions = {}) =>
  String(
    execFileSync("docker", args, {
      maxBuffer: 200 * 1024 * 1024,
      ...options,
    }) ?? "",
  );
const dockerBytes = (args: string[]) =>
  execFileSync("docker", args, { maxBuffer: 200 * 1024 * 1024 });
const mount = (id: string) => ["-v", `factory-${id}:/run/factory`];
// The project's settings, as read from the base commit. Agents get this volume read-only and
// owned by root, so they cannot change their own gates, limits or environment.
const configVolume = (id: string) => `factory-${id}-config`;
const configMount = (id: string) => [
  "-v",
  `${configVolume(id)}:/etc/factory:ro`,
  "-e",
  "FACTORY_CONFIG=/etc/factory/config.json",
];
function writeConfigVolume(id: string, settings: Config) {
  docker(["volume", "create", configVolume(id)]);
  docker(
    [
      "run",
      "--rm",
      "-i",
      "--network",
      "none",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--user",
      "root",
      "-v",
      `${configVolume(id)}:/etc/factory`,
      IMAGE,
      "sh",
      "-c",
      "cat > /etc/factory/config.json && chmod 444 /etc/factory/config.json",
    ],
    { input: JSON.stringify(settings, null, 2) },
  );
}
const envArgs = (settings: Config) =>
  Object.entries(settings.env).flatMap(([name, value]) => [
    "-e",
    `${name}=${value}`,
  ]);
// npm and uv download into this volume, shared by every container of every run, so a gate's
// `npm ci` mostly reads from disk. npm and uv check cached files against the lockfile hashes.
const CACHE_VOLUME = "factory-cache";
function cacheArgs() {
  docker(["volume", "create", CACHE_VOLUME]);
  // A new volume belongs to root, and the agents are not root.
  docker([
    "run",
    "--rm",
    "--network",
    "none",
    "--user",
    "root",
    "-v",
    `${CACHE_VOLUME}:/cache`,
    IMAGE,
    "chown",
    "engineer:engineer",
    "/cache",
  ]);
  return [
    "-v",
    `${CACHE_VOLUME}:/cache`,
    "-e",
    "npm_config_cache=/cache/npm",
    "-e",
    "UV_CACHE_DIR=/cache/uv",
    // uv downloads the Python a project asks for. Keep it in the cache, not in each container.
    "-e",
    "UV_PYTHON_INSTALL_DIR=/cache/python",
  ];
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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A plan written in advance spares the factory its own planning session. It is validated here,
// so a bad one fails before any container or volume exists.
function parsePlan(json: string) {
  const tasks: PlannedTask[] = JSON.parse(json);
  setPlan(
    initialState({ request: "", agents: 1, budgetUsd: 0, maxAttempts: 1 }),
    tasks,
  );
  return tasks;
}

// The most tasks that sit at the same dependency depth, which is how many can be built at once.
export function planWidth(tasks: PlannedTask[]) {
  const depth = new Map<string, number>();
  for (const task of tasks) {
    depth.set(
      task.id,
      1 + Math.max(0, ...(task.after ?? []).map((id) => depth.get(id) ?? 0)),
    );
  }
  const levels = [...depth.values()];
  return Math.max(
    ...levels.map((level) => levels.filter((other) => other === level).length),
  );
}

// Two is the floor because nobody reviews their own work.
function sizeFor(settings: Config, tasks?: PlannedTask[]) {
  if (!tasks) return settings.agents;
  return Math.min(settings.maxAutoAgents, Math.max(2, planWidth(tasks)));
}

const DELIVERIES: readonly string[] = ["none", "branch", "pr", "merge"];
const isDelivery = (value: string): value is Delivery =>
  DELIVERIES.includes(value);

// Optional "key: value" header lines, the request in plain words, then an optional plan.
// The project's own limits apply when they are given.
export function parseRequest(text: string, settings: Config = config): Job {
  let agents: number | "auto" = settings.agents;
  let budgetUsd = settings.budgetUsd;
  let deliver = "none";
  let model: string | undefined;
  const lines = text.replace(/\r/g, "").split("\n");
  while (lines.length) {
    const header = /^(agents|budget|deliver|model):\s*(\S+)\s*$/.exec(
      lines[0] ?? "",
    );
    if (!header) break;
    const [, key, value = ""] = header;
    if (key === "agents") agents = value === "auto" ? value : Number(value);
    if (key === "budget") budgetUsd = Number(value);
    if (key === "deliver") deliver = value;
    if (key === "model") model = value;
    lines.shift();
  }
  const [body, plan, ...extra] = lines.join("\n").split(/^--- plan ---$/m);
  if (extra.length)
    throw new Error("the request file may contain only one plan");
  const request = (body ?? "").trim();
  if (!request) throw new Error("the request file has no request text");
  const tasks = plan === undefined ? undefined : parsePlan(plan);
  const count = agents === "auto" ? sizeFor(settings, tasks) : agents;
  if (!Number.isInteger(count) || count < 1 || count > settings.maxAgents) {
    throw new Error(`agents must be "auto" or 1-${settings.maxAgents}`);
  }
  if (model && !/^claude-[a-z0-9-]+$/.test(model)) {
    throw new Error("model must be a Claude model id");
  }
  if (!(budgetUsd > 0))
    throw new Error("budget must be a positive number of US dollars");
  if (!isDelivery(deliver)) {
    throw new Error('deliver must be "none", "branch", "pr" or "merge"');
  }
  return {
    agents: count,
    budgetUsd,
    deliver,
    request,
    ...(model && { model }),
    ...(tasks && { tasks }),
  };
}

const git = (...args: string[]) =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 200 * 1024 * 1024,
  });
const publishes = (job: Job) => ["pr", "merge"].includes(job.deliver);

// A run starts from HEAD, so a merging run must start from exactly what is already on main.
// Anything else in HEAD would reach main without anyone having asked for it.
function assertOnBase() {
  git("fetch", "--quiet", "origin", baseBranch);
  if (
    git("status", "--porcelain", "--untracked-files=no").trim() ||
    git("rev-parse", "HEAD") !== git("rev-parse", `origin/${baseBranch}`)
  ) {
    throw new Error(
      `deliver: merge needs a clean checkout of "${baseBranch}" that matches origin/${baseBranch}`,
    );
  }
}

// The repository's own CI sees a different machine than the factory does, so wait for it too.
// Waiting on "any check" is not enough: a third-party check can pass before CI has even started.
// So wait for the workflow runs of exactly this commit, then for whatever else is attached.
export async function waitForChecks(
  url: string,
  sha: string,
  { attempts = 60, delayMs = 5000 } = {},
) {
  if (!fs.existsSync(path.join(root, ".github", "workflows"))) return;
  const passes = (args: string[]) =>
    spawnSync("gh", args, { cwd: root, stdio: "inherit" }).status === 0;
  const listRuns = (): { databaseId: number }[] =>
    JSON.parse(
      spawnSync(
        "gh",
        [
          "run",
          "list",
          "--commit",
          sha,
          "--event",
          "pull_request",
          "--json",
          "databaseId",
        ],
        { cwd: root, encoding: "utf8" },
      ).stdout || "[]",
    );
  let runs = listRuns();
  for (let attempt = 1; !runs.length; attempt += 1) {
    if (attempt >= attempts)
      throw new Error(`not merged: CI never started for ${url}`);
    await sleep(delayMs);
    runs = listRuns();
  }
  const green =
    runs.every((run) =>
      passes(["run", "watch", String(run.databaseId), "--exit-status"]),
    ) && passes(["pr", "checks", url, "--watch", "--fail-fast"]);
  if (!green) throw new Error(`not merged: CI did not pass for ${url}`);
}

// Merges exactly the commit that passed the gates, then brings the checkout up to date.
async function merge(id: string, url: string) {
  const head = git("rev-parse", `factory/${id}`).trim();
  await waitForChecks(url, head);
  execFileSync(
    "gh",
    ["pr", "merge", url, "--merge", "--match-head-commit", head],
    { cwd: root, stdio: "inherit" },
  );
  // A URL target sits on a detached HEAD and is brought up to date by the next run.
  if (git("branch", "--show-current").trim() === baseBranch)
    git("pull", "--quiet", "--ff-only", "origin", baseBranch);
  console.log(`merged into ${baseBranch}: ${url}`);
}

// The image holds the factory and generic tools only. A project's dependencies are installed by
// its own gates, through the shared cache volume.
function build() {
  docker(["build", "-f", path.join(here, "Dockerfile"), "-t", IMAGE, here], {
    stdio: "inherit",
  });
}

// A short-lived offline container with the run volume mounted.
const offline = (id: string, command: string[], extra: string[] = []) => [
  "run",
  "--rm",
  "-i",
  "--network",
  "none",
  ...mount(id),
  ...extra,
  IMAGE,
  ...command,
];
const once = (
  id: string,
  command: string[],
  options: ExecFileSyncOptions = {},
  extra: string[] = [],
) => docker(offline(id, command, extra), options);

// Runs the drafted gates once in the factory image, on the committed HEAD, with network.
function tryGates(dir: string, settings: Config) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-try-"));
  try {
    execFileSync("git", [
      "-C",
      dir,
      "bundle",
      "create",
      "--quiet",
      path.join(tmp, "t.bundle"),
      "HEAD",
    ]);
    const script =
      'const {runGates}=await import("/opt/factory/agent/bus.ts");' +
      "for(const g of JSON.parse(process.env.FACTORY_TRY_GATES)){const t=Date.now();" +
      "const f=runGates([g]);" +
      'console.log((f?"FAIL ":"ok   ")+Math.round((Date.now()-t)/1000)+"s "+g);' +
      "if(f)console.log(f.output.slice(-800))}";
    console.log("\nrunning the gates in the image (committed HEAD only)...");
    spawnSync(
      "docker",
      [
        "run",
        "--rm",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        "4g",
        "--pids-limit",
        "512",
        "-v",
        `${tmp}:/in:ro`,
        ...cacheArgs(),
        ...envArgs(settings),
        "-e",
        `FACTORY_TRY_GATES=${JSON.stringify(settings.gates)}`,
        IMAGE,
        "sh",
        "-c",
        `git clone -q /in/t.bundle work && cd work && node --input-type=module -e '${script}'`,
      ],
      { stdio: "inherit" },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Has Claude read the target and draft its settings. The draft is checked like a committed file,
// written to the factory's settings folder (git ignores it), and a person must review it: the gates decide what counts as passing.
function init(spec: string | undefined, withTry: boolean) {
  const { dir } = resolveTarget(spec);
  const file = settingsFile(dir);
  if (fs.existsSync(file))
    throw new Error(
      `${file} already exists. Edit it by hand, or delete it to draft a new one`,
    );
  if (spawnSync("claude", ["--version"], { stdio: "ignore" }).status !== 0)
    throw new Error("init needs the claude CLI on the host (claude --version)");
  console.log(`asking Claude to read ${dir} (read-only tools, at most $1)...`);
  const reply = spawnSync(
    "claude",
    [
      "-p",
      INIT_PROMPT,
      "--model",
      "claude-sonnet-5-5",
      "--tools",
      "Read,Grep,Glob",
      "--allowedTools",
      "Read,Grep,Glob",
      "--strict-mcp-config",
      // The target may be an untrusted clone: do not load its .claude/ settings or hooks.
      "--setting-sources",
      "user",
      "--no-session-persistence",
      "--max-budget-usd",
      "1",
      "--output-format",
      "json",
    ],
    { cwd: dir, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
  );
  if (reply.status !== 0)
    throw new Error(
      `claude failed: ${(reply.stderr || reply.stdout).slice(-500)}`,
    );
  const draft = parseDraft(String(JSON.parse(reply.stdout).result ?? ""));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(draft.config, null, 2)}\n`);
  console.log(`\nwrote ${file}\n\n${fs.readFileSync(file, "utf8")}`);
  if (draft.notes.length)
    console.log(`where each came from:\n- ${draft.notes.join("\n- ")}\n`);
  if (withTry) tryGates(dir, mergeConfig(defaults(), draft.config));
  console.log(
    "Read it. These commands decide what counts as passing, and they run in the containers.",
  );
}

// Validates a request file against the target's own settings, without starting anything.
function check(file: string | undefined, spec: string | undefined) {
  if (!file) throw new Error("usage: check <request.txt> --target <url|path>");
  const found = describeTarget(spec);
  const settings = loadProjectConfig(found.dir, found.base);
  const job = parseRequest(fs.readFileSync(file, "utf8"), settings);
  console.log(
    JSON.stringify(
      { ...job, tasks: job.tasks?.map((t) => t.id), base: found.base },
      null,
      2,
    ),
  );
}

function assertRunId(id: string | undefined): asserts id is string {
  if (!/^\d{14}$/.test(id ?? ""))
    throw new Error("expected a run id, such as 20260101120000");
}

// Run ids are UTC timestamps. mkdir is atomic, so runs started in the same second, even from
// separate processes, each get their own id and never share a volume or a folder.
export function claimRunId(now = Date.now()) {
  fs.mkdirSync(path.dirname(runDir("x")), { recursive: true });
  for (let at = now; ; at += 1000) {
    const id = new Date(at).toISOString().replace(/\D/g, "").slice(0, 14);
    try {
      fs.mkdirSync(runDir(id));
      return id;
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST"
      ))
        throw error;
    }
  }
}

interface Flags {
  fake?: boolean | undefined;
  target?: string | undefined;
}

async function run(file: string, { fake = false, target }: Flags = {}) {
  const found = describeTarget(target);
  useTarget(found);
  const settings = loadProjectConfig(found.dir, found.base);
  const job = parseRequest(fs.readFileSync(file, "utf8"), settings);
  const envFile = path.join(here, ".env");
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const auth = AUTH.filter((name) => process.env[name]);
  if (!fake && !auth.length)
    throw new Error(`set ${AUTH.join(" or ")} in factory/.env`);
  // Find a missing GitHub login now, not after the run has been paid for.
  if (!fake && publishes(job))
    execFileSync("gh", ["auth", "status"], { stdio: "ignore" });
  if (!fake && job.deliver === "merge") assertOnBase();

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
    root,
    "bundle",
    "create",
    "--quiet",
    base,
    "HEAD",
  ]);
  // The settings came from found.base, so the code must come from the same commit.
  if (git("rev-parse", "HEAD").trim() !== found.base)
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
  const cache = cacheArgs();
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
  const composeFile = path.join(here, "compose.yaml");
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
    const exits = names.map((name, i) => {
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
        : auth.flatMap((key) => ["-e", key]);
      if (job.model) access.push("-e", `FACTORY_MODEL=${job.model}`);
      docker([
        "run",
        "-d",
        "--name",
        name,
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--memory",
        "4g",
        "--pids-limit",
        "512",
        ...mount(id),
        ...configMount(id),
        ...envArgs(settings),
        ...cache,
        "-e",
        `FACTORY_AGENT=${agents[i]}`,
        ...access,
        IMAGE,
      ]);
      const logs = spawn("docker", ["logs", "-f", name]);
      const sink = fs.createWriteStream(path.join(out, `${agents[i]}.log`));
      for (const stream of [logs.stdout, logs.stderr]) {
        stream.on("data", (chunk) => {
          sink.write(chunk);
          process.stdout.write(chunk);
        });
      }
      return new Promise((resolve) => logs.on("close", resolve));
    });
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

  // The final gates may need npm to install packages. This container gets no credential.
  const report = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      ...(fake ? ["--network", "none"] : []),
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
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
  // A rehearsal with the fake agent must never publish anything.
  if (publishes(job) && report.status === 0 && !fake) {
    const url = openPr(id);
    if (job.deliver === "merge") await merge(id, url);
  } else if (job.deliver === "branch" && report.status === 0) collect(id);
  else console.log(`bring the code over with: node factory.ts collect ${id}`);
  return report.status;
}

// Runs requests one after another, each starting from what the one before merged. Every file is
// checked first, and the chain stops at the first run that fails.
async function chain(files: string[], flags: Flags) {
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

// Copies the integration branch into a new local branch. Nothing is pushed or merged.
function collect(id: string | undefined) {
  assertRunId(id);
  useTarget(loadRunTarget(id));
  const bundle = path.join(runDir(id), "result.bundle");
  const data = dockerBytes(
    offline(id, [
      "git",
      "-C",
      "/run/factory/hub.git",
      "bundle",
      "create",
      "-",
      "integration",
    ]),
  );
  fs.mkdirSync(runDir(id), { recursive: true });
  fs.writeFileSync(bundle, data);
  git("fetch", "--quiet", bundle, "integration");
  if (ATTRIBUTION.test(git("log", "--format=%B", "HEAD..FETCH_HEAD"))) {
    throw new Error(
      "refusing to create the branch: a commit has a Co-Authored-By or attribution line",
    );
  }
  git("branch", `factory/${id}`, "FETCH_HEAD");
  console.log(`created local branch factory/${id}`);
}

// Publishes a successful run as a pull request. Only the run's own branch is ever pushed.
function openPr(id: string | undefined) {
  assertRunId(id);
  const found = loadRunTarget(id);
  useTarget(found);
  const reportFile = path.join(runDir(id), "report.md");
  const passed =
    fs.existsSync(reportFile) &&
    fs
      .readFileSync(reportFile, "utf8")
      .startsWith("# Factory run: success, gates passed");
  if (!passed)
    throw new Error(
      `run ${id} has not finished successfully, so no pull request`,
    );

  const branch = `factory/${id}`;
  if (!git("branch", "--list", branch).trim()) collect(id);
  git("fetch", "--quiet", "origin", baseBranch);
  const changes = git(
    "log",
    "-p",
    "--format=%B",
    `origin/${baseBranch}..${branch}`,
  );

  const state: State = JSON.parse(once(id, ["cat", "/run/factory/state.json"]));
  // The project's own template, from the commit the run started on, else the factory's.
  let template: string;
  try {
    template = git("show", `${found.base}:.github/pull_request_template.md`);
  } catch {
    template = fs.readFileSync(
      path.join(here, "templates", "pull_request_template.md"),
      "utf8",
    );
  }
  const { title, body } = renderPr(template, state, id);
  if (SECRET.test(changes) || SECRET.test(body)) {
    throw new Error(
      "refusing to publish: the changes contain what looks like an Anthropic credential",
    );
  }
  const bodyFile = path.join(runDir(id), "pr.md");
  fs.writeFileSync(bodyFile, body);

  git("push", "--quiet", "origin", `refs/heads/${branch}:refs/heads/${branch}`);
  const url = execFileSync(
    "gh",
    [
      "pr",
      "create",
      "--base",
      baseBranch,
      "--head",
      branch,
      "--title",
      title,
      "--body-file",
      bodyFile,
    ],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  ).trim();
  console.log(url);
  return url;
}

function status(id: string | undefined) {
  assertRunId(id);
  loadRunTarget(id);
  console.log(
    once(id, ["sh", "-c", "bus status; echo; bus log"], {}, [
      "-e",
      "FACTORY_AGENT=host",
    ]),
  );
}

// Run volumes pile up. Remove the ones of runs that are old enough and whose result is safe in
// runs/<id>/result.bundle, then purge the same runs from the database when it is running.
// A run that was never collected keeps its volume, because that volume is the only copy of its work.
function clean(daysArg: string | undefined) {
  const days = daysArg === undefined ? config.retentionDays : Number(daysArg);
  if (!Number.isFinite(days) || days < 0)
    throw new Error("--days must be a number of days, 0 or more");
  const cutoff = Date.now() - days * 86_400_000;
  const names = docker(["volume", "ls", "--quiet"]).split("\n");
  for (const name of names) {
    const match = /^factory-(\d{14})(-config)?$/.exec(name);
    if (!match?.[1]) continue;
    const [, id] = match;
    // Run ids are UTC timestamps.
    const started = Date.UTC(
      Number(id.slice(0, 4)),
      Number(id.slice(4, 6)) - 1,
      Number(id.slice(6, 8)),
      Number(id.slice(8, 10)),
      Number(id.slice(10, 12)),
      Number(id.slice(12, 14)),
    );
    if (started > cutoff) continue;
    if (!fs.existsSync(path.join(runDir(id), "result.bundle"))) {
      console.log(
        `kept ${name}: run ${id} was not collected (node factory.ts collect ${id})`,
      );
      continue;
    }
    try {
      docker(["volume", "rm", name], { stdio: "ignore" });
      console.log(`removed ${name}`);
    } catch {
      console.log(`kept ${name}: still in use`);
    }
  }
  const compose = ["compose", "-f", path.join(here, "compose.yaml")];
  const up = spawnSync("docker", [...compose, "exec", "-T", "db", "true"]);
  if (up.status !== 0)
    return console.log("database is not running: nothing purged there");
  console.log(
    "database: " +
      docker(
        [
          ...compose,
          "exec",
          "-T",
          "db",
          "psql",
          "--quiet",
          "--tuples-only",
          "-U",
          "factory",
          "-d",
          "factory",
          "-c",
          `select runs_deleted || ' runs and ' || requests_deleted || ' requests purged' from purge_runs(make_interval(days => ${Math.floor(days)}))`,
        ],
        {},
      ).trim(),
  );
}

// Polls instead of using fs.watch, so a file is only picked up once it has stopped changing.
async function watch(flags: Flags) {
  const inbox = path.join(here, "inbox");
  const processed = path.join(inbox, "processed");
  fs.mkdirSync(processed, { recursive: true });
  console.log(`watching ${inbox}/*.txt`);
  for (;;) {
    const ready = fs
      .readdirSync(inbox)
      .sort()
      .find(
        (name) =>
          name.endsWith(".txt") &&
          Date.now() - fs.statSync(path.join(inbox, name)).mtimeMs > 3000,
      );
    if (ready) {
      // Move it first, so a request that fails is not retried forever and billed again.
      const taken = path.join(processed, `${Date.now()}-${ready}`);
      fs.renameSync(path.join(inbox, ready), taken);
      try {
        await run(taken, flags);
      } catch (error) {
        console.error(
          `${ready}: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
    await sleep(2000);
  }
}

if (process.argv[1] === import.meta.filename) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      fake: { type: "boolean" },
      target: { type: "string" },
      days: { type: "string" },
      try: { type: "boolean" },
    },
  });
  const [name = "", ...rest] = positionals;
  const [argument] = rest;
  const commands: Record<string, () => unknown> = {
    build,
    run: async () => {
      process.exitCode = await chain(rest, values);
    },
    watch: () => watch(values),
    start: async () => (await import("./tui.ts")).start(values.target),
    clean: () => clean(values.days),
    check: () => check(argument, values.target),
    settings: () => console.log(settingsFile(resolveTarget(values.target).dir)),
    init: () => init(values.target, Boolean(values.try)),
    status: () => status(argument),
    collect: () => collect(argument),
    pr: () => openPr(argument),
  };
  try {
    if (!Object.hasOwn(commands, name))
      throw new Error(`commands: ${Object.keys(commands).join(", ")}`);
    await commands[name]?.();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
